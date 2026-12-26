import * as Accordion from '@radix-ui/react-accordion';
import { IconFileText, IconRefresh } from '@tabler/icons-react';
import { AnimatePresence, motion, useIsPresent } from 'framer-motion';
import { useRef, type ComponentProps, type ReactNode } from 'react';
import { Link } from 'react-router';
import { confirmationPointer } from '@/components/ui/Dialog/anchor-position';
import { DisclosureIndicator } from '@/components/ui/DisclosureIndicator/DisclosureIndicator';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/Select/Select';
import { containerHealthReason, healthMark } from '@/desktop/container-health';
import { OrbisMotionConfig } from '@/desktop/motion-config';
import { prefersReducedMotion } from '@/desktop/motion-setting';
import { revealPageFocus } from '@/desktop/window-viewport';
import { formatBytes } from '@/lib/format-bytes';
import { AppLifecycleDialog } from '@/modules/app/components/dialogs/app-lifecycle-dialog';
import { containerHealthFilter } from './container-health-filter';
import { ContainerReadings, type FullList } from './container-readings';

function ResourceDetailsMotion({ children }: { children: ReactNode }) {
  const present = useIsPresent();
  const body = useRef<HTMLDivElement>(null);
  const reduced = prefersReducedMotion();
  return (
    <motion.div
      ref={body}
      inert={!present}
      aria-hidden={!present}
      style={{ overflow: 'hidden' }}
      initial={reduced ? false : { height: 0, opacity: 0 }}
      animate={{ height: 'auto', opacity: 1 }}
      exit={{ height: 0, opacity: 0, transition: { duration: reduced ? 0 : 0.2 } }}
      transition={{ duration: reduced ? 0 : 0.24, ease: [0.32, 0.08, 0.24, 1] }}
      onAnimationComplete={() => {
        const active = document.activeElement;
        if (present && active instanceof HTMLElement && body.current?.contains(active)) revealPageFocus(active);
      }}
    >
      {children}
    </motion.div>
  );
}

const StatusChoice: FullList['StatusChoice'] = ({ filter, choose }) => (
  <Select
    value={filter}
    onValueChange={(value) => {
      choose(containerHealthFilter(value));
    }}
  >
    <SelectTrigger fitContent className="container-health-select" value={filter} aria-label="Container status">
      <SelectValue />
    </SelectTrigger>
    <SelectContent>
      <SelectItem value="all">All containers</SelectItem>
      <SelectItem value="attention">Needs attention</SelectItem>
      <SelectItem value="running">Running</SelectItem>
      <SelectItem value="stopped">Stopped</SelectItem>
    </SelectContent>
  </Select>
);

const List: FullList['List'] = ({ expanded, setExpanded, children }) => (
  <OrbisMotionConfig>
    <Accordion.Root type="multiple" value={expanded} onValueChange={setExpanded} asChild>
      {children}
    </Accordion.Root>
  </OrbisMotionConfig>
);

const Entry: FullList['Entry'] = ({ item, label, health, needsAttention, address, expanded, restart, children }) => (
  <Accordion.Item value={item.id} asChild>
    <li part="list.item" {...healthMark(health)} className="container-resource-entry" data-container={item.name}>
      <Accordion.Header className="container-resource-row-heading" aria-label={label}>
        <Accordion.Trigger className="container-resource-toggle">
          {children}
          <DisclosureIndicator />
          <span className="visually-hidden">Container details</span>
        </Accordion.Trigger>
      </Accordion.Header>
      <AnimatePresence initial={false}>
        {expanded ? (
          <Accordion.Content key={item.id} className="container-resource-expanded" forceMount>
            <ResourceDetailsMotion>
              <div className="container-resource-detail-body">
                <p>{containerHealthReason(item)}</p>
                {item.readiness?.lastCheckAt ? (
                  <p>
                    Last healthcheck: <time dateTime={item.readiness.lastCheckAt}>{new Date(item.readiness.lastCheckAt).toLocaleTimeString()}</time>
                  </p>
                ) : null}
                <dl part="facts">
                  <div>
                    <dt part="facts.name">State</dt>
                    <dd part="facts.value">{item.state}</dd>
                  </div>
                  <div>
                    <dt part="facts.name">Healthcheck</dt>
                    <dd part="facts.value">{item.health === 'not-configured' ? 'Not configured' : health.label}</dd>
                  </div>
                  <div>
                    <dt part="facts.name">Memory limit</dt>
                    <dd part="facts.value">{formatBytes(item.memoryLimitBytes)}</dd>
                  </div>
                  <div>
                    <dt part="facts.name">Network received / sent</dt>
                    <dd part="facts.value">
                      {formatBytes(item.receivedBytes)} / {formatBytes(item.transmittedBytes)}
                    </dd>
                  </div>
                  <div>
                    <dt part="facts.name">Disk read / written</dt>
                    <dd part="facts.value">
                      {formatBytes(item.blockReadBytes)} / {formatBytes(item.blockWriteBytes)}
                    </dd>
                  </div>
                </dl>
                {address || restart ? (
                  <div className="container-resource-actions">
                    {address ? (
                      <Link part="button" className="container-resource-action" to={address}>
                        Open application
                      </Link>
                    ) : null}
                    {address && needsAttention ? (
                      <Link part="button" className="container-resource-action" to={`${address}?tab=logs`}>
                        <IconFileText part="button.icon" size={17} aria-hidden="true" />
                        <span part="button.label" className="orbis-control-label">
                          View logs
                        </span>
                      </Link>
                    ) : null}
                    {restart ? (
                      <button
                        part="button"
                        type="button"
                        className="container-resource-action"
                        onClick={(event) => restart(event.currentTarget, confirmationPointer(event, event.currentTarget))}
                      >
                        <IconRefresh part="button.icon" size={17} aria-hidden="true" />
                        <span part="button.label" className="orbis-control-label">
                          Restart app
                        </span>
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            </ResourceDetailsMotion>
          </Accordion.Content>
        ) : null}
      </AnimatePresence>
    </li>
  </Accordion.Item>
);

const full: FullList = { StatusChoice, List, Entry, Restart: (props) => <AppLifecycleDialog action="restart" {...props} /> };

export const ContainerResources = (props: Omit<ComponentProps<typeof ContainerReadings>, 'full'>) => (
  <ContainerReadings compact={false} {...props} full={full} />
);
