import { useEffect, useState, type ReactNode } from 'react';
import { useLocation } from 'react-router';
import { ContainerResources } from '@/components/container-resources/container-resources';
import { SelectionGroup } from '@/components/ui/SelectionGroup/SelectionGroup';
import { HostProcessesView } from './host-processes';

export function MonitorUsage() {
  const location = useLocation();
  const [source, setSource] = useState<'containers' | 'processes'>(() => (location.hash === '#processes' ? 'processes' : 'containers'));
  const [allContainers, setAllContainers] = useState(true);
  useEffect(() => {
    if (location.hash === '#processes') setSource('processes');
    if (location.hash === '#containers') {
      setSource('containers');
      setAllContainers(true);
    }
  }, [location.hash]);
  return (
    <div className="monitor-usage-panel">
      <SelectionGroup as="fieldset" className="monitor-usage-source">
        <legend className="visually-hidden">Resource usage</legend>
        <button part="button" type="button" aria-pressed={source === 'containers'} onClick={() => setSource('containers')}>
          <span part="button.label" className="orbis-control-label">
            Containers
          </span>
        </button>
        <button part="button" type="button" aria-pressed={source === 'processes'} onClick={() => setSource('processes')}>
          <span part="button.label" className="orbis-control-label">
            Host processes
          </span>
        </button>
      </SelectionGroup>
      {source === 'processes' ? <p className="monitor-usage-scope">CPU: 100% is one core. Host process and container readings overlap.</p> : null}
      {source === 'containers' ? (
        <>
          <ContainerResources compact={!allContainers} />
          <button
            part="button"
            className="monitor-detail-action"
            type="button"
            aria-expanded={allContainers}
            onClick={() => setAllContainers((value) => !value)}
          >
            {allContainers ? 'Show top running containers' : 'Browse containers and health'}
          </button>
          {allContainers ? null : <p className="monitor-usage-scope">Top four running containers, ordered by the selected metric.</p>}
        </>
      ) : (
        <HostProcessesView />
      )}
    </div>
  );
}

export function MonitorDisclosure({ title, openRequest, children }: { title: string; openRequest?: string; children: ReactNode }) {
  const [open, setOpen] = useState(Boolean(openRequest));
  useEffect(() => {
    if (openRequest) setOpen(true);
  }, [openRequest]);
  return (
    <details part="section" className="monitor-detail-disclosure" open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary part="section.title">{title}</summary>
      {open ? <div className="monitor-disclosure-content">{children}</div> : null}
    </details>
  );
}
