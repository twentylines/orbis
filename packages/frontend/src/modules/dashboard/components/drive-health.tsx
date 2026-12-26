import { SelectionGroup } from '@/components/ui/SelectionGroup/SelectionGroup';
import { driveHealthOptions, watchDriveTests } from '@/desktop/drive-test-activity';
import { RecoveryProgressBar } from '@/components/recovery-progress/recovery-progress';
import { createSearchMatcher } from '@runtipi/common/search';
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AnimatePresence, motion } from 'framer-motion';
import { OrbisMotionConfig } from '@/desktop/motion-config';
import * as Accordion from '@radix-ui/react-accordion';
import { IconCheck, IconDatabase, IconRefresh, IconAlertTriangle } from '@tabler/icons-react';
import { DisclosureIndicator } from '@/components/ui/DisclosureIndicator/DisclosureIndicator';
import type { DriveHealth, DriveHealthState } from '@runtipi/common/schemas/drive-health';
import { useWindowVisible } from '@/desktop/window-visibility';
import { useServerPath } from '@/desktop/cluster-data';
import { useOptionalCluster } from '@/desktop/cluster';
import { driveSelfTestIssue, driveTestProgress, requestDriveSelfTest } from '@/desktop/drive-self-test';
import { useReducedMotion } from '@/desktop/motion-preferences';
import { useAppContext } from '@/context/app-context';
import { Dialog, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@/components/ui/Dialog/Dialog';
import { PressedDialogContent } from '@/components/ui/Dialog/PressedDialogContent';
import { formatBytes } from '@/lib/format-bytes';
import { SmartToolsInstaller } from './smart-tools-installer';
import './drive-health.css';

const labels: Record<DriveHealthState, string> = {
  passed: 'Passed',
  warning: 'Needs attention',
  failed: 'Failing',
  unavailable: 'Unavailable',
  sleeping: 'Sleeping',
};
const healthLevel: Partial<Record<DriveHealthState, { 'data-level': string }>> = {
  passed: { 'data-level': 'success' },
  warning: { 'data-level': 'warning' },
  failed: { 'data-level': 'error' },
};
const reading = (value: number | null, unit = '') => (value === null ? 'Not reported' : `${value.toLocaleString()}${unit}`);
const temperature = (value: number | null) => reading(value, ' °C');

function DriveTable({ label, headings, children }: { label: string; headings: string[]; children: ReactNode }) {
  return (
    // biome-ignore lint/a11y/noNoninteractiveTabindex: This bounded table region needs native keyboard scrolling.
    <section className="drive-health-table-scroll" tabIndex={0} aria-label={label}>
      <table part="table">
        <thead part="table.head">
          <tr>
            {headings.map((heading) => (
              <th part="table.cell" key={heading}>
                {heading}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </section>
  );
}

function DriveMetrics({ values }: { values: [label: string, value: string][] }) {
  return (
    <dl part="facts" className="drive-health-metrics">
      {values
        .filter(([, value]) => value !== 'Not reported')
        .map(([label, value]) => (
          <div key={label}>
            <dt part="facts.name">{label}</dt>
            <dd part="facts.value">{value}</dd>
          </div>
        ))}
    </dl>
  );
}

function DriveTestLog({ tests }: { tests: DriveHealth['tests'] }) {
  return (
    <ul part="list" className="drive-health-test-log drive-health-self-test-log">
      {tests.map((entry, index) => (
        <li part="list.item" key={`${entry.type}-${entry.hours}-${index}`}>
          <span className="drive-health-test-copy">
            <span part="list.item.label">{entry.type}</span>
            <strong part="list.item.detail" data-failed={entry.passed === false}>
              {entry.status}
            </strong>
          </span>
          <span part="list.item.detail" className="drive-health-test-age">
            <span>Power-on time</span>
            <span>{reading(entry.hours, ' h')}</span>
          </span>
        </li>
      ))}
    </ul>
  );
}

export function DriveHealthView() {
  const visible = useWindowVisible();
  const serverPath = useServerPath();
  const server = useOptionalCluster()?.selectedServer;
  const path = serverPath('/api/system/drives');
  const { user } = useAppContext();
  const client = useQueryClient();
  const reduced = useReducedMotion();
  const [selected, setSelected] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [attention, setAttention] = useState(false);
  const [confirmation, setConfirmation] = useState<{ drive: DriveHealth; kind: 'short' | 'extended' | 'abort' } | null>(null);
  const retry = useRef<HTMLButtonElement>(null);
  const options = driveHealthOptions(path);
  const query = useQuery({
    ...options,
    enabled: visible,
    refetchInterval: (query) =>
      query.state.data?.available
        ? query.state.data.stale || query.state.data.drives.some((drive) => drive.selfTest.running)
          ? 10_000
          : 30_000
        : query.state.data?.reason === 'Collecting drive health readings.'
          ? 5000
          : 60_000,
  });
  const test = useMutation({
    meta: { invalidates: false },
    mutationFn: ({ drive, kind }: NonNullable<typeof confirmation>) =>
      requestDriveSelfTest({ id: drive.id, kind, serverId: server && !server.local ? server.id : null }),
    retry: false,
    onError: () => {
      // A lost acknowledgement may still mean the device started its test.
      void client.invalidateQueries({ queryKey: options.queryKey, exact: true });
    },
    onSuccess: () => {
      watchDriveTests(path, true);
      client.setQueryData(options.queryKey, (sample) => (sample?.available ? { ...sample, stale: true } : sample));
      setConfirmation(null);
      void client.invalidateQueries({ queryKey: options.queryKey, exact: true });
    },
  });
  useLayoutEffect(() => {
    if (!test.isError) return;
    const action = retry.current;
    const target = action?.disabled ? action.closest('[role="dialog"]')?.querySelector<HTMLButtonElement>('button:not(:disabled)') : action;
    target?.focus();
  }, [test.isError]);
  const data = query.data?.available ? query.data : null;
  const delayed = !data || data.stale || query.isError;
  const confirmedDrive = data?.drives.find((drive) => drive.id === confirmation?.drive.id);
  const confirmationIssue = driveSelfTestIssue(confirmation?.kind, confirmedDrive, delayed);
  const needingAttention = data?.drives.filter((drive) => drive.health === 'warning' || drive.health === 'failed') ?? [];
  const match = createSearchMatcher(search);
  const drives = data?.drives.filter((drive) => (!attention || needingAttention.includes(drive)) && match(drive.model, drive.device) > 0) ?? [];
  const active = drives.find((drive) => drive.id === selected) ?? drives[0];
  const progress = active && driveTestProgress(active.selfTest, delayed);
  // Retire the acknowledgement as soon as the drive has reported again.
  // A later connectivity loss must not replay an old start/stop message.
  const { isSuccess, reset } = test;
  useLayoutEffect(() => {
    if (isSuccess && !delayed) reset();
  }, [isSuccess, delayed, reset]);
  const pendingTest = test.isSuccess && test.variables.drive.id === active?.id && delayed;
  const requestTest = (drive: DriveHealth, kind: 'short' | 'extended' | 'abort') => {
    test.reset();
    setConfirmation({ drive, kind });
  };
  return (
    <OrbisMotionConfig>
      <section part="section" className="drive-health" aria-labelledby="drive-health-title" tabIndex={-1} data-dialog-focus-fallback>
        <header className="drive-health-heading">
          <div>
            <h2 part="section.title" id="drive-health-title">
              <IconDatabase size={22} aria-hidden="true" />
              <span className="orbis-control-label">Drive health</span>
            </h2>
            <p>Physical disks · SMART, NVMe and memory cards</p>
          </div>
          <button part="button" type="button" className="btn" onClick={() => void query.refetch()} disabled={query.isFetching}>
            <IconRefresh part="button.icon" size={18} aria-hidden="true" />
            <span part="button.label" className="orbis-control-label">
              Refresh
            </span>
          </button>
        </header>
        {query.isPending ? (
          <output part="status" data-status="busy">
            Reading drive health…
          </output>
        ) : null}
        {query.isError ? (
          <p part="notice" data-level="error" role="alert" className="workspace-message">
            Drive health could not be loaded. Try refreshing.
          </p>
        ) : null}
        {query.data?.available === false && !query.data.toolsMissing ? (
          <output part="notice" data-level="warning" className="workspace-message">
            {query.data.reason}
          </output>
        ) : null}
        {user?.operator && query.data?.available === false ? (
          <SmartToolsInstaller
            key={path}
            serverId={server && !server.local ? server.id : null}
            drivePath={path}
            missing={!query.isError && query.data.toolsMissing === true}
            visible={visible}
          />
        ) : null}
        {data ? (
          <>
            <div className="drive-health-toolbar">
              <SelectionGroup as="fieldset" className="drive-health-filter">
                <legend className="visually-hidden">Show drives</legend>
                <button part="button" type="button" aria-pressed={!attention} onClick={() => setAttention(false)}>
                  All drives <span>{data.drives.length}</span>
                </button>
                <button part="button" type="button" aria-pressed={attention} onClick={() => setAttention(true)}>
                  Needs attention <span>{needingAttention.length}</span>
                </button>
              </SelectionGroup>
              <input
                part="field"
                type="search"
                className="form-control"
                aria-label="Find a drive"
                placeholder="Find a drive"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
              />
            </div>
            <p className="drive-health-sampling">
              {delayed ? 'Readings delayed · last sample ' : 'Last checked '}
              {new Date(data.sampledAt).toLocaleTimeString()}. Checks respect standby when the device supports power detection.
            </p>
            {data.limited ? (
              <p part="notice" data-level="warning" className="workspace-message">
                Some drives aren’t reporting their health. Orbis will check again automatically.
              </p>
            ) : null}
            {data.historyAvailable ? null : (
              <p part="notice" data-level="warning" className="workspace-message">
                Drive history could not be saved. Current readings remain available.
              </p>
            )}
            {drives.length ? (
              <div className="drive-health-layout">
                <section part="list" className="drive-health-list" aria-label="Physical drives">
                  {drives.map((drive) => (
                    <button
                      part="list.item"
                      {...(drive.health === 'failed' ? { 'data-status': 'failed' } : undefined)}
                      type="button"
                      key={drive.id}
                      className="drive-health-device"
                      aria-pressed={active?.id === drive.id}
                      onClick={() => setSelected(drive.id)}
                    >
                      <IconDatabase part="list.item.icon" size={24} aria-hidden="true" />
                      <span className="drive-health-device-copy">
                        <strong part="list.item.label">{drive.model}</strong>
                        <span part="list.item.detail" className="drive-health-device-identity">
                          {drive.model !== drive.device ? (
                            <span className="drive-health-device-path">{drive.device}</span>
                          ) : (
                            <span>{drive.protocol}</span>
                          )}
                          <span>{drive.capacityBytes === null ? 'Capacity unavailable' : formatBytes(drive.capacityBytes)}</span>
                        </span>
                        <span className="drive-health-device-values">
                          <span part="status" {...healthLevel[drive.health]} className="drive-health-state" data-health={drive.health}>
                            {drive.health === 'passed' ? (
                              <IconCheck part="status.icon" size={14} aria-hidden="true" />
                            ) : drive.health === 'failed' || drive.health === 'warning' ? (
                              <IconAlertTriangle part="status.icon" size={14} aria-hidden="true" />
                            ) : null}
                            {labels[drive.health]}
                          </span>
                          {drive.temperature === null ? null : <span>{temperature(drive.temperature)}</span>}
                        </span>
                      </span>
                    </button>
                  ))}
                </section>
                <AnimatePresence mode="wait" initial={false}>
                  {active ? (
                    <motion.article
                      key={active.id}
                      part="page.detail"
                      className="drive-health-detail"
                      initial={{ opacity: 0, y: reduced ? 0 : 6 }}
                      animate={{ opacity: 1, y: 0 }}
                      exit={{ opacity: 0 }}
                      transition={{ duration: reduced ? 0 : 0.16 }}
                      aria-label={`${active.model} health details`}
                    >
                      <header>
                        <div>
                          <h3 part="section.title">{active.model}</h3>
                          <p>
                            {active.protocol}
                            {active.model === active.device ? '' : ` · ${active.device}`}
                            {active.firmware ? ` · Firmware ${active.firmware}` : ''}
                          </p>
                        </div>
                        <span part="status" {...healthLevel[active.health]} className="drive-health-state" data-health={active.health}>
                          {labels[active.health]}
                        </span>
                      </header>
                      {active.reasons.length ? (
                        <ul part="list" className="drive-health-reasons">
                          {active.reasons.map((reason) => (
                            <li part="list.item" key={reason}>
                              {reason}
                            </li>
                          ))}
                        </ul>
                      ) : active.health === 'passed' ? (
                        <p className="drive-health-passed">
                          {delayed ? 'The last successful reading reported no SMART warnings.' : 'No SMART warnings reported.'} A passed check does
                          not guarantee a drive will not fail.
                        </p>
                      ) : (
                        <p className="drive-health-passed">
                          {active.health === 'sleeping'
                            ? 'This drive is sleeping. Automatic checks leave it asleep; current SMART health is not available.'
                            : active.health === 'unavailable'
                              ? 'Current SMART health could not be read from this device.'
                              : active.health === 'failed'
                                ? 'The drive reports a failing SMART health check. Back up important data.'
                                : 'The drive reported a health warning without further details.'}
                        </p>
                      )}
                      <DriveMetrics
                        values={[
                          ['Capacity', active.capacityBytes === null ? 'Not reported' : formatBytes(active.capacityBytes)],
                          ['Temperature', temperature(active.temperature)],
                          ['Endurance used', reading(active.percentageUsed, '%')],
                          ['Power-on time', reading(active.powerOnHours, ' h')],
                          ['Spare capacity', reading(active.availableSpare, '%')],
                          ['Reallocated sectors', reading(active.reallocatedSectors)],
                          ['Pending sectors', reading(active.pendingSectors)],
                          ['Uncorrectable sectors', reading(active.uncorrectableSectors)],
                          ['Media errors', reading(active.mediaErrors)],
                        ]}
                      />
                      {active.selfTest.supported || active.selfTest.running || active.tests.length ? (
                        <section part="section" className="drive-health-tests" aria-label="Drive self-tests">
                          <h4 part="section.title">Self-tests</h4>
                          {active.selfTest.running || pendingTest ? (
                            <div className="drive-test-progress">
                              <output>
                                {pendingTest
                                  ? test.variables?.kind === 'abort'
                                    ? 'Stopping self-test…'
                                    : 'Starting self-test…'
                                  : delayed
                                    ? 'Waiting for drive readings'
                                    : progress === undefined
                                      ? 'Testing drive'
                                      : `Self-test · ${progress}% complete`}
                              </output>
                              <RecoveryProgressBar label="Self-test progress" percentage={progress} />
                            </div>
                          ) : (
                            <p>
                              {active.selfTest.supported
                                ? 'Run a device-supported test without taking the disk offline.'
                                : 'Self-tests are not available through this device or host connection.'}
                            </p>
                          )}
                          {pendingTest ? null : active.selfTest.supported && user?.operator ? (
                            <div className="drive-health-actions">
                              {active.selfTest.running ? (
                                <button part="button" className="btn" type="button" onClick={() => requestTest(active, 'abort')}>
                                  Stop test
                                </button>
                              ) : (
                                <>
                                  <button part="button" className="btn" type="button" disabled={delayed} onClick={() => requestTest(active, 'short')}>
                                    Short test{active.selfTest.shortMinutes ? ` · ~${active.selfTest.shortMinutes} min` : ''}
                                  </button>
                                  <button
                                    part="button"
                                    className="btn"
                                    type="button"
                                    disabled={delayed}
                                    onClick={() => requestTest(active, 'extended')}
                                  >
                                    Extended test{active.selfTest.extendedMinutes ? ` · ~${active.selfTest.extendedMinutes} min` : ''}
                                  </button>
                                </>
                              )}
                            </div>
                          ) : active.selfTest.supported ? (
                            <p>An operator account is required to run a self-test.</p>
                          ) : null}
                          {!pendingTest && delayed && !active.selfTest.running && active.selfTest.supported && user?.operator ? (
                            <p>Refresh drive health successfully before starting a self-test.</p>
                          ) : null}
                          {active.tests.length ? (
                            <>
                              <h5 part="section.title" className="drive-health-latest-test">
                                Latest result
                              </h5>
                              <DriveTestLog tests={active.tests.slice(0, 1)} />
                              {active.tests.length > 1 ? (
                                <Accordion.Root type="single" collapsible className="drive-health-test-history" data-reduced-motion={reduced}>
                                  <Accordion.Item value="history">
                                    <Accordion.Header className="drive-health-test-history-heading" asChild>
                                      <h5>
                                        <Accordion.Trigger part="button" className="drive-health-test-history-toggle">
                                          <span>Earlier results · {active.tests.length - 1}</span>
                                          <DisclosureIndicator />
                                        </Accordion.Trigger>
                                      </h5>
                                    </Accordion.Header>
                                    <Accordion.Content className="drive-health-test-history-content">
                                      <DriveTestLog tests={active.tests.slice(1)} />
                                    </Accordion.Content>
                                  </Accordion.Item>
                                </Accordion.Root>
                              ) : null}
                            </>
                          ) : (
                            <p part="empty">No self-test results reported.</p>
                          )}
                        </section>
                      ) : null}
                      {[active.errorCount, active.unsafeShutdowns, active.bytesRead, active.bytesWritten].some((value) => value !== null) ? (
                        <details part="section" className="drive-health-disclosure">
                          <summary part="section.title">More drive statistics</summary>
                          <DriveMetrics
                            values={[
                              ['Error log entries', reading(active.errorCount)],
                              ['Unsafe shutdowns', reading(active.unsafeShutdowns)],
                              ['Data read', active.bytesRead === null ? 'Not reported' : formatBytes(active.bytesRead)],
                              ['Data written', active.bytesWritten === null ? 'Not reported' : formatBytes(active.bytesWritten)],
                            ]}
                          />
                        </details>
                      ) : null}
                      {active.errors.length || active.errorCount !== null ? (
                        <details part="section" className="drive-health-disclosure">
                          <summary part="section.title">
                            Device error log · {active.errorCount === null ? 'count unavailable' : active.errorCount.toLocaleString()}
                          </summary>
                          <p>Entries can describe past command errors. Review them alongside current SMART warnings.</p>
                          {active.errors.length ? (
                            <ul part="list" className="drive-health-test-log">
                              {active.errors.map((error, index) => (
                                <li part="list.item" key={`${error.summary}-${index}`}>
                                  <span>{error.summary}</span>
                                  <span>{reading(error.hours, ' h')}</span>
                                </li>
                              ))}
                            </ul>
                          ) : (
                            <p part="empty">No detailed error entries reported.</p>
                          )}
                        </details>
                      ) : null}
                      <details part="section" className="drive-health-disclosure">
                        <summary part="section.title">Health history · last 7 days</summary>
                        <p>
                          Hourly peak values and the most severe health state are retained while Drive health is open. Idle periods have no samples.
                        </p>
                        {active.history.length ? (
                          <DriveTable
                            label="Drive health history"
                            headings={['Recorded', 'Health', 'Temperature', 'Wear', 'Pending sectors', 'Media errors']}
                          >
                            {[...active.history].reverse().map((point) => (
                              <tr part="row" key={point.at}>
                                <td part="table.cell">{new Date(point.at).toLocaleString()}</td>
                                <td part="table.cell">{labels[point.health]}</td>
                                <td part="table.cell">{temperature(point.temperature)}</td>
                                <td part="table.cell">{reading(point.percentageUsed, '%')}</td>
                                <td part="table.cell">{reading(point.pendingSectors)}</td>
                                <td part="table.cell">{reading(point.mediaErrors)}</td>
                              </tr>
                            ))}
                          </DriveTable>
                        ) : (
                          <p part="empty">No history has been recorded for this drive yet.</p>
                        )}
                      </details>
                      {active.attributes.length ? (
                        <details part="section" className="drive-health-disclosure">
                          <summary part="section.title">SMART attributes · {active.attributes.length}</summary>
                          <p>Names and raw units are supplied by the manufacturer. Raw values are not comparable across models.</p>
                          <DriveTable label="SMART attributes" headings={['Attribute', 'Value', 'Worst', 'Threshold', 'Raw']}>
                            {active.attributes.map((attribute) => (
                              <tr part="row" key={attribute.id} data-failed={attribute.failing}>
                                <td part="table.cell">
                                  {attribute.id} · {attribute.name.replaceAll('_', ' ')}
                                </td>
                                <td part="table.cell">{reading(attribute.value)}</td>
                                <td part="table.cell">{reading(attribute.worst)}</td>
                                <td part="table.cell">{reading(attribute.threshold)}</td>
                                <td part="table.cell">{attribute.raw}</td>
                              </tr>
                            ))}
                          </DriveTable>
                        </details>
                      ) : null}
                    </motion.article>
                  ) : null}
                </AnimatePresence>
              </div>
            ) : (
              <p part="empty">{search || attention ? 'No drives match this filter.' : 'No supported physical disks were reported by the host.'}</p>
            )}
          </>
        ) : null}
        <Dialog
          open={confirmation !== null}
          onOpenChange={(open) => {
            if (!open && !test.isPending) setConfirmation(null);
          }}
        >
          <PressedDialogContent kind="question" closeDisabled={test.isPending} size="sm" className="drive-health-confirmation-dialog">
            <DialogHeader>
              <DialogTitle>
                {confirmation?.kind === 'abort'
                  ? 'Stop drive self-test?'
                  : `Run ${confirmation?.kind === 'extended' ? 'an extended' : 'a short'} self-test?`}
              </DialogTitle>
            </DialogHeader>
            <DialogDescription>
              <p className="drive-health-confirmation-device">
                <strong>{confirmation?.drive.model}</strong>
                <span>{confirmation?.drive.device}</span>
              </p>
              <p>
                {confirmation?.kind === 'abort'
                  ? 'The drive may record this test as aborted. Existing data is kept.'
                  : 'The disk stays online. A test can slow disk access and can wake a sleeping drive. Keep a current backup of important data.'}
              </p>
              {test.isError ? (
                <p part="notice" data-level="error" role="alert" className="drive-health-command-error">
                  <IconAlertTriangle size={18} aria-hidden="true" />
                  <span>{test.error.message}</span>
                </p>
              ) : null}
              {confirmationIssue ? (
                <p>
                  <output>{confirmationIssue}</output>
                </p>
              ) : null}
            </DialogDescription>
            <DialogFooter>
              <button data-cancel part="button" type="button" className="btn" disabled={test.isPending} onClick={() => setConfirmation(null)}>
                Cancel
              </button>
              <button
                part="button"
                ref={retry}
                type="button"
                className="btn btn-primary"
                disabled={test.isPending || (test.isError && query.isFetching) || !confirmation || Boolean(confirmationIssue)}
                onClick={() => {
                  if (confirmation) test.mutate(confirmation);
                }}
              >
                {test.isPending ? 'Sending request…' : confirmation?.kind === 'abort' ? 'Stop test' : 'Start self-test'}
              </button>
            </DialogFooter>
          </PressedDialogContent>
        </Dialog>
      </section>
    </OrbisMotionConfig>
  );
}
