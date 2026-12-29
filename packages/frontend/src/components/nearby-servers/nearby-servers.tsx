import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/Select/Select';
import { useWindowVisible } from '@/desktop/window-visibility';
import { initialNearbySearch, NearbySearch } from './nearby-search';
import type { ClusterTailnetServer } from '@runtipi/common/schemas/cluster';
import type { NearbyCandidate } from './nearby-api';
import './nearby-servers.css';

export function NearbyResult({
  item,
  disabled,
  action = 'Select',
  onSelect,
}: {
  item: NearbyCandidate;
  disabled: boolean;
  action?: string;
  onSelect: () => void;
}) {
  return (
    <li part="list.item">
      <div>
        <strong part="list.item.label">Orbis {item.id.slice(0, 6)}</strong>
        <span part="list.item.detail">
          {item.kind === 'address' ? (item.port === 80 ? item.address : `${item.address}:${item.port}`) : item.origin}
        </span>
      </div>
      <Button type="button" variant="outline" disabled={disabled} onClick={onSelect}>
        {action}
      </Button>
    </li>
  );
}

export function NearbyServers({
  action,
  disabled,
  tailnet = [],
  onRefresh,
  onSelect,
}: {
  action?: string;
  disabled?: boolean;
  /** Servers found through Tailscale. One that is also at home is listed once. */
  tailnet?: ClusterTailnetServer[];
  onRefresh?: () => void;
  onSelect: (origin: string) => void;
}) {
  const visible = useWindowVisible();
  const [state, setState] = useState(initialNearbySearch);
  const search = useRef<NearbySearch | null>(null);
  if (!search.current) search.current = new NearbySearch(setState);
  const controller = search.current;
  const { interfaces, selected, message, busy } = state;
  const atHome = new Set(tailnet.flatMap(({ lan }) => (lan ? [new URL(lan).hostname] : [])));
  const candidates = state.candidates.filter(({ address }) => !atHome.has(address));
  useEffect(() => {
    if (visible) void controller.show();
    else {
      controller.hide();
      setState(controller.snapshot);
    }
    return () => controller.hide();
  }, [visible, controller]);
  return (
    <div className="nearby-servers">
      <div className="nearby-servers-controls">
        {interfaces && interfaces.length > 1 ? (
          <Select
            value={selected}
            onValueChange={(value) => {
              void controller.select(value);
            }}
            disabled={!visible}
          >
            <SelectTrigger label="Private LAN interface" className="nearby-interface-select">
              <SelectValue placeholder="Choose an interface" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="" disabled>
                Choose an interface
              </SelectItem>
              {interfaces.map((item) => (
                <SelectItem key={item.id} value={item.id}>
                  {item.id} · {item.address}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : (
          <span>On your network</span>
        )}
        <Button
          type="button"
          variant="outline"
          disabled={busy || !visible}
          onClick={() => {
            void controller.refresh();
            onRefresh?.();
          }}
        >
          Refresh
        </Button>
      </div>
      <output aria-live="polite">{busy ? 'Searching…' : tailnet.length ? '' : message}</output>
      {candidates.length || tailnet.length ? (
        <ul part="list">
          {tailnet.map(({ id, name, url }) => (
            <li key={id} part="list.item">
              <div>
                <strong part="list.item.label">{name}</strong>
                <span part="list.item.detail">{new URL(url).host} on Tailscale</span>
              </div>
              <Button type="button" variant="outline" disabled={!visible || disabled === true} onClick={() => onSelect(url)}>
                {action}
              </Button>
            </li>
          ))}
          {candidates.map((item) => (
            <NearbyResult
              key={item.id}
              item={item}
              action={action}
              disabled={busy || !visible || disabled === true}
              onSelect={() => {
                const origin = controller.choose(item.id);
                if (origin) onSelect(origin);
              }}
            />
          ))}
        </ul>
      ) : null}
    </div>
  );
}
