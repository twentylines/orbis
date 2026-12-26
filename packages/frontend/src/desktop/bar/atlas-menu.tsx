import { IconChevronRight, IconLogout, IconMoon, IconPower, IconRefresh, IconServer, IconStack2, IconSun, type Icon } from '@tabler/icons-react';
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { OrbisLogo } from '@/components/orbis-logo/orbis-logo';
import { SelectionGroup } from '@/components/ui/SelectionGroup/SelectionGroup';
import { useAppContext } from '@/context/app-context';
import { usePour } from '@/modules/ask/use-pour';
import { useDecided } from '@/modules/themes/active-look';
import { sureInAnyTheme } from '@/modules/themes/loader/plain-question';
import { endOrbis, endsOrbis, inSentinel } from '@/modules/themes/session/end-orbis';
import { type ClusterServer, useCluster, useClusterConnection, useServerLabel } from '../cluster';
import { useDesktopPreferences } from '../preferences';
import { useServerStates } from '../server-state';
import { TailscaleAccessControl } from '../tailscale-control';
import './atlas-menu.css';

type Power = 'suspend' | 'restart' | 'off';
type Question = { action: string; title: string; text: string; yes: string };
const powers: { id: Power; label: string; Icon: Icon }[] = [
  { id: 'suspend', label: 'Suspend', Icon: IconMoon },
  { id: 'restart', label: 'Restart', Icon: IconRefresh },
  { id: 'off', label: 'Shut down', Icon: IconPower },
];
const suspend: Question = {
  action: 'suspend-orbis',
  title: 'Suspend Orbis?',
  text: 'Pauses Orbis to free memory. Your apps keep running.',
  yes: 'Suspend',
};
const questions: Record<'orbis' | 'server', Record<Power, Question>> = {
  orbis: {
    suspend,
    restart: { action: 'restart-orbis', title: 'Restart Orbis?', text: 'Restarts Orbis. Your apps keep running.', yes: 'Restart' },
    off: {
      action: 'turn-off-orbis',
      title: 'Shut down Orbis?',
      text: 'Your apps keep running. To start Orbis again, run `orbis` on the server.',
      yes: 'Shut down',
    },
  },
  server: {
    suspend,
    restart: { action: 'restart-server', title: 'Restart the server?', text: 'Restarts the server and interrupts every app.', yes: 'Restart' },
    off: { action: 'turn-off-server', title: 'Shut down the server?', text: 'Stops every app and turns the server off.', yes: 'Shut down' },
  },
};

const end = (action: string) => {
  const sentinel = () => window.location.assign(`/recovery/${inSentinel[action] ?? ''}`);
  if (endsOrbis(action)) void endOrbis(action, sentinel);
  else sentinel();
};

function Servers({ servers, onSelect }: { servers: ClusterServer[]; onSelect: (id: string) => void }) {
  const states = useServerStates(servers);
  return servers.map(({ id, name }, index) => {
    const state = states[index];
    return (
      <button key={id} type="button" className="atlas-row" onClick={() => onSelect(id)}>
        <IconServer size={20} aria-hidden="true" />
        <span>{name}</span>
        {state && state.kind !== 'online' && state.kind !== 'checking' ? <small>{state.label}</small> : null}
      </button>
    );
  });
}

export function AtlasMenu({
  chip,
  open,
  leaving,
  onClose,
  onGone,
  onLogout,
  onRack,
}: {
  chip: RefObject<HTMLButtonElement | null>;
  open: boolean;
  leaving: boolean;
  onClose: () => void;
  onGone: () => void;
  onLogout: () => void;
  onRack: () => void;
}) {
  const { operator } = useAppContext().user;
  const { preferences, resolvedMode, update } = useDesktopPreferences();
  const decided = useDecided();
  const cluster = useCluster();
  const name = useServerLabel();
  const connection = useClusterConnection();
  const body = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<CSSProperties>();
  const [asked, setAsked] = useState<Power>();
  const [asking, setAsking] = useState(false);
  const servers = cluster.data?.servers ?? [];
  const others = servers.filter(({ id }) => id !== cluster.selectedId);
  const local = servers.find((server) => server.local);
  const question = asked && questions[preferences.powerControl ?? 'orbis'][asked];
  // Power always means the server this page comes from, also while it shows another one.
  const title =
    question && cluster.selectedId !== cluster.data?.localId && local ? question.title.replace('?', ` on ${local.name}?`) : question?.title;

  useLayoutEffect(() => {
    const follow = () => {
      const box = chip.current?.getBoundingClientRect();
      if (box) setPlace({ left: box.left, top: box.top, maxHeight: `calc(100dvh - ${box.top + 16}px)` });
    };
    follow();
    window.addEventListener('resize', follow);
    return () => window.removeEventListener('resize', follow);
  }, [chip]);
  const poured = open && place !== undefined;
  usePour(poured, body, chip, () => {
    onGone();
  });
  useLayoutEffect(() => {
    if (poured) body.current?.focus({ preventScroll: true });
    else if (place && body.current?.contains(document.activeElement)) chip.current?.focus({ preventScroll: true });
  }, [poured, place, chip]);

  const back = () => {
    setAsking(false);
    requestAnimationFrame(() => body.current?.querySelector<HTMLElement>(`[data-power="${asked}"]`)?.focus({ preventScroll: true }));
  };
  const step = useRef<() => void>(undefined);
  step.current = asking ? back : onClose;
  useEffect(() => {
    if (!open) return;
    const away = (event: Event) => {
      if (!(event.target instanceof Element) || body.current?.contains(event.target) || event.target.closest('[role="menu"], [role="dialog"]'))
        return;
      onClose();
    };
    const key = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      step.current?.();
    };
    document.addEventListener('pointerdown', away);
    document.addEventListener('focusin', away);
    document.addEventListener('keydown', key);
    return () => {
      document.removeEventListener('pointerdown', away);
      document.removeEventListener('focusin', away);
      document.removeEventListener('keydown', key);
    };
  }, [open, onClose]);

  const move = (event: KeyboardEvent) => {
    if (asking || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const all = [...(body.current?.querySelectorAll<HTMLElement>('button') ?? [])].filter((one) => !one.closest('[inert]'));
    const at = all.indexOf(document.activeElement as HTMLElement);
    const next =
      event.key === 'Home' ? 0 : event.key === 'End' ? all.length - 1 : event.key === 'ArrowDown' ? at + 1 : at < 0 ? all.length - 1 : at - 1;
    all[(next + all.length) % all.length]?.focus();
  };
  const select = (id: string) => {
    onClose();
    cluster.select(id);
  };
  const confirm = async () => {
    if (!question || !title || !(await sureInAnyTheme({ title, warnings: [question.text.replaceAll('`', '')], yes: question.yes }))) return;
    onClose();
    end(question.action);
  };
  const Asked = powers.find(({ id }) => id === asked)?.Icon;
  if (!place) return null;
  return createPortal(
    <div className="atlas-menu orbis-theme" style={place} data-open={open || undefined} inert={!open}>
      <div
        ref={body}
        role="dialog"
        aria-label="Server menu"
        tabIndex={-1}
        className="atlas-menu-body"
        data-asks={asking || undefined}
        onKeyDown={move}
      >
        <div className="atlas-top">
          <OrbisLogo size={32} />
          <div>
            <b>{name}</b>
            <small data-trouble={connection.state === 'connected' ? undefined : ''}>
              {connection.state === 'connected' ? `Connected, ${connection.label}` : connection.label}
            </small>
          </div>
        </div>
        <div className="atlas-rest" inert={asking}>
          {decided.has('mode') ? null : (
            <SelectionGroup className="atlas-modes" role="radiogroup" aria-label="Light or dark">
              {(['light', 'dark'] as const).map((mode) => (
                // biome-ignore lint/a11y/useSemanticElements: The shared selection follows buttons.
                <button
                  key={mode}
                  type="button"
                  role="radio"
                  aria-checked={resolvedMode === mode}
                  data-selection-active={resolvedMode === mode}
                  onClick={() => update({ mode })}
                >
                  {mode === 'light' ? <IconSun size={17} aria-hidden="true" /> : <IconMoon size={17} aria-hidden="true" />}
                  {mode === 'light' ? 'Light' : 'Dark'}
                </button>
              ))}
            </SelectionGroup>
          )}
          {servers.length > 1 ? (
            <>
              <button type="button" className="atlas-caption" aria-label="Switch server in the rack" onClick={onRack}>
                Switch server
                <IconChevronRight size={14} aria-hidden="true" />
              </button>
              <Servers servers={others} onSelect={select} />
              {cluster.merged ? null : (
                <button type="button" className="atlas-row" onClick={() => select('all')}>
                  <IconStack2 size={20} aria-hidden="true" />
                  <span>All servers</span>
                </button>
              )}
            </>
          ) : null}
          <TailscaleAccessControl place="menu" />
          <hr />
        </div>
        <div className="atlas-power">
          <div inert={asking}>
            {operator
              ? powers.map(({ id, label, Icon: Glyph }) => (
                  <button
                    key={id}
                    type="button"
                    className="atlas-row"
                    data-power={id}
                    onClick={() => {
                      setAsked(id);
                      setAsking(true);
                    }}
                  >
                    <Glyph size={20} aria-hidden="true" />
                    <span>{label}</span>
                  </button>
                ))
              : null}
            <button
              type="button"
              className="atlas-row"
              disabled={leaving}
              onClick={() => {
                onClose();
                onLogout();
              }}
            >
              <IconLogout size={20} aria-hidden="true" />
              <span>Log out</span>
            </button>
          </div>
          {question && Asked ? (
            <div
              key={asked}
              role="alertdialog"
              aria-label={title}
              aria-describedby="atlas-question-text"
              className="atlas-question"
              data-open={asking || undefined}
              inert={!asking}
              style={{ '--from': powers.findIndex(({ id }) => id === asked) } as CSSProperties}
              onAnimationEnd={({ target, currentTarget }) => target === currentTarget && !asking && setAsked(undefined)}
            >
              <b>
                <Asked size={20} aria-hidden="true" />
                {title}
              </b>
              <p id="atlas-question-text">{question.text.split('`').map((part, index) => (index % 2 ? <code key={part}>{part}</code> : part))}</p>
              <div>
                <button type="button" ref={(button) => button?.focus({ preventScroll: true })} onClick={back}>
                  Cancel
                </button>
                <button type="button" data-yes="" onClick={() => void confirm()}>
                  {question.yes}
                </button>
              </div>
            </div>
          ) : null}
        </div>
      </div>
    </div>,
    document.body,
  );
}
