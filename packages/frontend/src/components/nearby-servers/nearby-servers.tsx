import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/Select/Select';
import { useWindowVisible } from '@/desktop/window-visibility';
import { initialNearbySearch, NearbySearch } from './nearby-search';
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

export function NearbyServers({ action, disabled, onSelect }: { action?: string; disabled?: boolean; onSelect: (origin: string) => void }) {
  const visible = useWindowVisible();
  const [state, setState] = useState(initialNearbySearch);
  const search = useRef<NearbySearch | null>(null);
  if (!search.current) search.current = new NearbySearch(setState);
  const controller = search.current;
  const { interfaces, selected, candidates, message, busy } = state;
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
        <Button type="button" variant="outline" disabled={busy || !visible} onClick={() => void controller.refresh()}>
          Refresh
        </Button>
      </div>
      <output aria-live="polite">{busy ? 'Searching…' : message}</output>
      {candidates.length ? (
        <ul part="list">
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
