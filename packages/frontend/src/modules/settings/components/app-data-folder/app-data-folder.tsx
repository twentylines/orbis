import { startAppMutation } from '@/api-client/@tanstack/react-query.gen';
import { Button } from '@/components/ui/Button';
import { InlineFeedback } from '@/components/ui/Alert/Alert';
import { Dialog, DialogFeedback, DialogFooter, DialogHeader, DialogSection, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { PressedDialogContent } from '@/components/ui/Dialog/PressedDialogContent';
import { Input } from '@/components/ui/Input';
import { RecoveryProgress } from '@/components/recovery-progress/recovery-progress';
import { useAppContext } from '@/context/app-context';
import { appDataMoveActive, appDataMoveStep, appDataOptions, type AppDataReview, type AppDataStatus } from '@/desktop/app-data-move';
import { appMutationInvalidation } from '@/desktop/app-event-cache';
import { hostRequest } from '@/desktop/core-update-api';
import { useAppNames } from '@/desktop/task-centre-records';
import { formatBackupBytes } from '@/modules/system-backups/format-backup';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { SettingRow } from '../setting-rows/setting-rows';
import './app-data-folder.css';

const recent = 24 * 60 * 60;
const day = (seconds: number) => new Date(seconds * 1000).toLocaleDateString(undefined, { dateStyle: 'medium' });

type Question = { title: string; text: string; confirm: string; loses: boolean; action: 'go-on' | 'settle' | 'old/remove'; body: object };

function FailedApp({ name, urn, reason }: { name: string; urn: string | null; reason: string }) {
  const { t } = useTranslation();
  const start = useMutation({ ...startAppMutation(), meta: { invalidates: appMutationInvalidation(urn ?? '', true) } });
  return (
    <InlineFeedback variant="warning">
      <p>{t('SETTINGS_GENERAL_APP_DATA_FAILED', { app: name, reason: start.error?.message ?? reason })}</p>
      {urn ? (
        <Button
          type="button"
          variant="outline"
          disabled={start.isPending}
          aria-busy={start.isPending}
          onClick={() => start.mutate({ path: { urn } })}
        >
          {t('SETTINGS_GENERAL_APP_DATA_FAILED_RETRY')}
        </Button>
      ) : null}
    </InlineFeedback>
  );
}

export function AppDataFolder({ label, saved }: { label: string; saved?: string }) {
  const { t } = useTranslation();
  const { user } = useAppContext();
  const queryClient = useQueryClient();
  const options = appDataOptions(user.id);
  const { data, error } = useQuery(options);
  const [folder, setFolder] = useState<string | null>(null);
  const [question, setQuestion] = useState<Question | null>(null);
  const names = useAppNames();

  const review = useMutation({
    meta: { invalidates: false },
    mutationFn: (target: string) => hostRequest<AppDataReview>('app-data/check', { folder: target }),
  });
  const change = useMutation({
    meta: { invalidates: false },
    mutationFn: ({ action, body }: { action: 'move' | 'cancel' | Question['action']; body: object }) =>
      hostRequest<AppDataStatus>(`app-data/${action}`, body),
    onSuccess: (status) => {
      setFolder(null);
      setQuestion(null);
      queryClient.setQueryData(options.queryKey, status);
    },
    onError: (_, { action }) => {
      if (action === 'go-on') setQuestion(null);
      return queryClient.invalidateQueries({ queryKey: options.queryKey });
    },
  });

  const move = data?.move;
  const active = move && appDataMoveActive(move) ? move : null;
  const settled = move && !active && Date.now() / 1000 - move.changed < recent ? move : null;
  const busy = review.isPending || change.isPending;
  const plan = review.data;

  const open = () => {
    review.reset();
    change.reset();
    setFolder('');
  };
  const ask = (next: Question) => {
    change.reset();
    setQuestion(next);
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    event.stopPropagation();
    if (busy || !folder?.trim()) return;
    change.reset();
    if (plan) change.mutate({ action: 'move', body: { folder } });
    else review.mutate(folder);
  };
  const problem = review.error ?? change.error;

  return (
    <div className="app-data-folder">
      <SettingRow id="setting-appDataPath" label={label} detail={data?.folder ?? saved}>
        {data && !active && !data.missing && !data.split ? (
          <Button type="button" onClick={open}>
            {t('SETTINGS_GENERAL_APP_DATA_MOVE')}
          </Button>
        ) : null}
      </SettingRow>
      {active ? (
        <>
          <RecoveryProgress
            label={appDataMoveStep(active)}
            completed={active.percent ?? 0}
            total={active.percent === null ? null : 100}
            unit="percent"
          />
          <p>{t('SETTINGS_GENERAL_APP_DATA_MOVING', { path: active.to })}</p>
          {active.state === 'changing' ? (
            <Button type="button" variant="outline" disabled={busy} onClick={() => change.mutate({ action: 'cancel', body: { id: active.id } })}>
              {t('APP_ACTION_CANCEL')}
            </Button>
          ) : null}
        </>
      ) : data?.missing ? (
        <InlineFeedback variant="warning">
          <p>
            {[
              data.missing.reason ?? t('SETTINGS_GENERAL_APP_DATA_MISSING', { path: data.missing.path }),
              data.missing.replaced && t('SETTINGS_GENERAL_APP_DATA_MISSING_REPLACED', { path: data.missing.path }),
            ]
              .filter(Boolean)
              .join(' ')}
          </p>
          {data.missing.replaced ? (
            <Button
              type="button"
              variant="outline"
              onClick={() =>
                ask({
                  title: t('SETTINGS_GENERAL_APP_DATA_MISSING_COPY_TITLE'),
                  text: t('SETTINGS_GENERAL_APP_DATA_MISSING_COPY_TEXT', { path: data.missing?.path }),
                  confirm: t('SETTINGS_GENERAL_APP_DATA_MISSING_COPY'),
                  loses: false,
                  action: 'go-on',
                  body: { copy: true, id: data.missing?.copyId },
                })
              }
            >
              {t('SETTINGS_GENERAL_APP_DATA_MISSING_COPY')}
            </Button>
          ) : null}
          <Button
            type="button"
            variant="outline"
            onClick={() =>
              ask({
                title: t('SETTINGS_GENERAL_APP_DATA_MISSING_TITLE'),
                text: data.missing?.since
                  ? t('SETTINGS_GENERAL_APP_DATA_MISSING_TEXT_OLD', { date: day(data.missing.since) })
                  : t('SETTINGS_GENERAL_APP_DATA_MISSING_TEXT'),
                confirm: t('SETTINGS_GENERAL_APP_DATA_MISSING_GO_ON'),
                loses: true,
                action: 'go-on',
                body: { copy: false, id: data.missing?.fallbackId },
              })
            }
          >
            {t('SETTINGS_GENERAL_APP_DATA_MISSING_GO_ON')}
          </Button>
        </InlineFeedback>
      ) : data?.split ? (
        <InlineFeedback variant="warning">
          <p>{t('SETTINGS_GENERAL_APP_DATA_SPLIT', { used: data.split, path: data.home })}</p>
          <Button
            type="button"
            variant="outline"
            onClick={() =>
              ask({
                title: t('SETTINGS_GENERAL_APP_DATA_SPLIT_TITLE'),
                text: t('SETTINGS_GENERAL_APP_DATA_SPLIT_TEXT', { used: data.split, path: data.home }),
                confirm: t('SETTINGS_GENERAL_APP_DATA_SPLIT_FIX'),
                loses: false,
                action: 'settle',
                body: {},
              })
            }
          >
            {t('SETTINGS_GENERAL_APP_DATA_SPLIT_FIX')}
          </Button>
        </InlineFeedback>
      ) : null}
      {!data && error ? <InlineFeedback variant="warning">{error.message}</InlineFeedback> : null}
      {settled?.state === 'complete' ? (
        <InlineFeedback variant="success">{[t('SETTINGS_GENERAL_APP_DATA_MOVED', { path: settled.to }), ...settled.notes].join(' ')}</InlineFeedback>
      ) : null}
      {settled?.state === 'undone' ? (
        <InlineFeedback>{[t('SETTINGS_GENERAL_APP_DATA_NOT_MOVED'), settled.reason, ...settled.notes].filter(Boolean).join(' ')}</InlineFeedback>
      ) : null}
      {active || data?.missing
        ? null
        : move?.failed.map(({ app, reason }) => (
            <FailedApp key={app} name={names.get(app) ?? (app.split(':')[0] as string)} urn={app.includes(':') ? app : null} reason={reason} />
          ))}
      {active
        ? null
        : data?.old.map((copy) => (
            <InlineFeedback key={copy.path} variant="info">
              <p>
                {[
                  t('SETTINGS_GENERAL_APP_DATA_OLD', { path: copy.path, date: day(copy.since) }),
                  copy.bytes > 0 && t('SETTINGS_GENERAL_APP_DATA_OLD_SIZE', { size: formatBackupBytes(copy.bytes) }),
                  copy.reason,
                ]
                  .filter(Boolean)
                  .join(' ')}
              </p>
              <Button
                type="button"
                variant="outline"
                disabled={copy.removing}
                aria-busy={copy.removing}
                onClick={() =>
                  ask({
                    title: t('SETTINGS_GENERAL_APP_DATA_OLD_REMOVE_TITLE'),
                    text: t('SETTINGS_GENERAL_APP_DATA_OLD_REMOVE_TEXT', { path: copy.path }),
                    confirm: t('SETTINGS_GENERAL_APP_DATA_OLD_REMOVE'),
                    loses: true,
                    action: 'old/remove',
                    body: { path: copy.path },
                  })
                }
              >
                {t(copy.removing ? 'SETTINGS_GENERAL_APP_DATA_OLD_REMOVING' : 'SETTINGS_GENERAL_APP_DATA_OLD_REMOVE')}
              </Button>
            </InlineFeedback>
          ))}
      {change.error && folder === null && !question ? <InlineFeedback>{change.error.message}</InlineFeedback> : null}

      <Dialog open={folder !== null} onOpenChange={(next) => !next && !busy && setFolder(null)}>
        <PressedDialogContent size="sm" closeDisabled={busy} aria-describedby={undefined}>
          <DialogHeader>
            <DialogTitle>{t('SETTINGS_GENERAL_APP_DATA_MOVE_TITLE')}</DialogTitle>
          </DialogHeader>
          <form onSubmit={submit}>
            <DialogSection>
              <Input
                name="newAppDataPath"
                label={t('SETTINGS_GENERAL_APP_DATA_NEW_FOLDER')}
                placeholder="/mnt/disk"
                autoCapitalize="none"
                autoComplete="off"
                spellCheck={false}
                value={folder ?? ''}
                disabled={busy}
                onChange={(event) => {
                  review.reset();
                  change.reset();
                  setFolder(event.target.value);
                }}
              />
              {plan ? (
                <>
                  <p>{t('SETTINGS_GENERAL_APP_DATA_PLAN', { path: plan.to, free: formatBackupBytes(plan.free) })}</p>
                  <p>{t('SETTINGS_GENERAL_APP_DATA_PLAN_HOW')}</p>
                  <p>{t('SETTINGS_GENERAL_APP_DATA_PLAN_KEPT')}</p>
                </>
              ) : null}
              {plan?.notes.map((note) => (
                <InlineFeedback key={note} variant="warning">
                  {note}
                </InlineFeedback>
              ))}
              {problem ? <InlineFeedback>{problem.message}</InlineFeedback> : null}
            </DialogSection>
            <DialogFooter>
              <Button type="button" variant="outline" disabled={busy} onClick={() => setFolder(null)}>
                {t('APP_ACTION_CANCEL')}
              </Button>
              <Button type="submit" intent={plan ? 'primary' : 'default'} disabled={busy || !folder?.trim()} aria-busy={busy}>
                {t(plan ? 'SETTINGS_GENERAL_APP_DATA_MOVE' : 'SETTINGS_GENERAL_APP_DATA_CHECK')}
              </Button>
            </DialogFooter>
          </form>
        </PressedDialogContent>
      </Dialog>

      <Dialog open={question !== null} onOpenChange={(next) => !next && !busy && setQuestion(null)}>
        <PressedDialogContent size="sm" closeDisabled={busy} aria-describedby={undefined}>
          <DialogHeader>
            <DialogTitle>{question?.title}</DialogTitle>
          </DialogHeader>
          <DialogSection>{question?.text}</DialogSection>
          {change.error ? <DialogFeedback>{change.error.message}</DialogFeedback> : null}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={() => setQuestion(null)}>
              {t('APP_ACTION_CANCEL')}
            </Button>
            <Button
              type="button"
              intent={question?.loses ? 'danger' : 'primary'}
              disabled={busy}
              aria-busy={busy}
              onClick={() => question && change.mutate(question)}
            >
              {question?.confirm}
            </Button>
          </DialogFooter>
        </PressedDialogContent>
      </Dialog>
    </div>
  );
}
