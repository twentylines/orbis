import { createFormat, resolveTemplate, type ViewNode } from '@runtipi/common/schemas/template-view';
import { limits } from '@runtipi/common/schemas/theme/basics';
import type { TemplateNode } from '@runtipi/common/schemas/theme/template';
import {
  createContext,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ComponentType,
  type ReactNode,
} from 'react';
import { WakeButton } from '@/components/recovery-progress/wake-button';
import { Button } from '@/components/ui/Button';
import { readCachedDesktopPreferences } from '@/desktop/preferences';
import { useMinute } from '@/modules/widgets/widget-data';
import { own, TemplateView, type Scene, type TemplateHost } from '@/modules/widgets/template-view';
import { namesIn, themeTypes } from '../templates/template-names';
import { PlainScreen } from './plain-screen';
import { closeCover, coverPerson, coverPlayed, type Cover, type SessionTemplate } from './session-cover';
import './session-screen.css';

/** Long enough to be read, so that a quick server does not make it flash. */
const shortest = 600;
const patience = 15_000;
const stillness = 60_000;
type Play = { hurry: boolean; report: (id: string, played: boolean | null) => void };
const PlayContext = createContext<Play>({ hurry: false, report: () => undefined });

/** Scenes beside each other. When what they depend on changes and the one on the screen is gone, the new ones start from the first. */
function Scenes({ scenes, host }: { scenes: Scene[]; host: TemplateHost }) {
  const id = useId();
  const { hurry, report } = useContext(PlayContext);
  const [at, setAt] = useState<string>();
  const index = Math.max(
    0,
    scenes.findIndex(({ key }) => key === at),
  );
  const scene = scenes[hurry ? scenes.length - 1 : index];
  const next = scenes[index + 1]?.key;
  const [played, setPlayed] = useState<string>();
  const time = (scene?.seconds ?? 0) * 1000 || shortest;
  const key = scene?.key;
  useEffect(() => {
    if (hurry || key === undefined) return;
    const timer = window.setTimeout(() => (next === undefined ? setPlayed(key) : setAt(next)), time);
    return () => window.clearTimeout(timer);
  }, [hurry, key, next, time]);
  const done = hurry || (next === undefined && played === key);
  useLayoutEffect(() => report(id, done), [report, id, done]);
  useLayoutEffect(() => () => report(id, null), [report, id]);
  return scene ? (
    <div key={scene.key} className="session-scene" {...own(scene.classes)}>
      <TemplateView nodes={scene.children} host={host} />
    </div>
  ) : null;
}

const hasAction = (nodes: readonly ViewNode[], action: string): boolean =>
  nodes.some((node) => (node.type === 'part' && node.press?.action === action) || ('children' in node && hasAction(node.children, action)));
const hasPart = (nodes: readonly ViewNode[], name: string): boolean =>
  nodes.some((node) => (node.type === 'part' && node.name === name) || ('children' in node && hasPart(node.children, name)));
const says = (nodes: readonly ViewNode[], words: string): boolean =>
  nodes.some((node) => (node.type === 'text' && node.text.includes(words)) || ('children' in node && says(node.children, words)));
/** What is still there once every scene has played. */
const lasting = (nodes: readonly ViewNode[]): ViewNode[] => {
  const last = nodes.filter(({ type }) => type === 'scene').at(-1);
  return nodes
    .filter((node) => node.type !== 'scene' || node === last)
    .map((node) => ('children' in node ? { ...node, children: lasting(node.children) } : node) as ViewNode);
};
/** The button of a theme that wakes Orbis. */
export const WakePart = ({
  node,
  children,
  waking,
  ...rest
}: { node: Extract<ViewNode, { type: 'part' }>; children: ReactNode; waking?: boolean | undefined } & Pick<
  ComponentProps<typeof Button>,
  'ref' | 'onClick'
>) => (
  <Button
    type="button"
    part="button power.wake"
    aria-label={waking ? 'Waking Orbis' : 'Wake Orbis'}
    aria-busy={waking || undefined}
    {...own(node.classes)}
    {...rest}
  >
    {node.children.length ? children : 'Wake Orbis'}
  </Button>
);
const toSentinel = () => window.location.assign('/recovery/');

/** Turns startup.html or shutdown.html into the screen that covers Orbis. It needs no server and no signed-in page. Without a template it is a plain one. */
export function createSessionScreen(
  template: SessionTemplate,
  nodes: readonly TemplateNode[] | null,
  asset: TemplateHost['asset'],
): ComponentType<{ cover: Cover }> {
  const names = namesIn(nodes ?? []);
  const known = nodes ? JSON.stringify(nodes).includes('"reconnect"') : false;
  const hasClock = names.has('clock.time') || names.has('clock.date');

  return function SessionScreen({ cover }) {
    const { id, reason, step, progress, problem, failed, ready, wake, waking, afterRestart, target } = cover;
    const screen = useRef<HTMLDialogElement>(null);
    const wakeButton = useRef<HTMLButtonElement>(null);
    const groups = useRef(new Map<string, boolean>());
    const [played, setPlayed] = useState(false);
    const [begun, setBegun] = useState(false);
    const [still, setStill] = useState<string>();
    const [hurry, setHurry] = useState(cover.played);
    const ending = Boolean(ready || cover.over);
    const over = Boolean(cover.over && cover.played);
    const now = useMinute(hasClock);
    const [format] = useState(() => createFormat({ hour12: readCachedDesktopPreferences().appearance.timeFormat === '12h' }));

    useLayoutEffect(() => {
      const element = screen.current;
      if (!element) return;
      if (element.showModal) element.showModal();
      else element.setAttribute('open', '');
      element.focus({ preventScroll: true });
      return () => element.close?.();
    }, []);
    useEffect(() => {
      const timer = window.setTimeout(() => setBegun(true), shortest);
      return () => window.clearTimeout(timer);
    }, []);
    // Signing in or out gives way to what is behind it. Everything else gets a way to Sentinel once nothing happens any more.
    const givesWay = !problem && (template === 'startup' || reason === 'logout');
    useEffect(() => {
      if (!givesWay) return;
      const timer = window.setTimeout(() => closeCover(id, true), patience);
      return () => window.clearTimeout(timer);
    }, [givesWay, id]);
    const state = JSON.stringify([reason, step, progress, ending, over, waking]);
    const isOff = over && target === 'server';
    useEffect(() => {
      const timer = window.setTimeout(() => setStill(state), stillness);
      return () => window.clearTimeout(timer);
    }, [state]);
    const leads = Boolean(problem || (still === state && !wake && !givesWay && !isOff));
    useEffect(() => {
      if (!ending) return;
      const timer = window.setTimeout(() => setHurry(true), limits.sceneOvertime * 1000);
      return () => window.clearTimeout(timer);
    }, [ending]);
    const finished = hurry || (played && begun);
    useEffect(() => {
      if (!ending || !finished) return;
      if (ready) closeCover(id);
      else coverPlayed(id);
    }, [ending, finished, ready, id]);
    useEffect(() => {
      if (over && wake) wakeButton.current?.focus({ preventScroll: true });
    }, [over, wake]);

    const play = useMemo<Play>(() => {
      const report: Play['report'] = (group, state) => {
        if (state === null) groups.current.delete(group);
        else groups.current.set(group, state);
        setPlayed([...groups.current.values()].every(Boolean));
      };
      return { hurry, report };
    }, [hurry]);
    useLayoutEffect(() => setPlayed([...groups.current.values()].every(Boolean)), []);

    const { user, server } = coverPerson();
    const values = {
      'clock.time': now,
      'clock.date': now,
      'server.name': server ?? 'Orbis',
      'user.name': user ?? '',
      // A theme from before this reason had a name shows its restart.
      'session.reason': reason === 'reconnect' && !known ? 'restart' : reason,
      'session.step': step,
      ...(target && { 'session.target': target }),
      ...(over && { 'session.over': true }),
      ...(waking && { 'session.waking': true }),
      ...(afterRestart && { 'session.after-restart': true }),
      ...(progress !== undefined && { 'session.progress': progress }),
      ...(problem && { 'session.problem': problem }),
      ...(failed && { 'session.failed': true }),
    };
    const view = resolveTemplate(nodes ?? [], { types: themeTypes, lists: {}, values }, format);
    const stays = lasting(view);
    const press = () => {
      if (!waking) wake?.();
    };
    const host: TemplateHost = {
      asset,
      press: ({ action }) => (action === 'open-sentinel' ? toSentinel : undefined),
      scenes: (scenes) => <Scenes scenes={scenes} host={host} />,
      part: (node, children) =>
        node.name !== 'power.wake' ? undefined : over && wake ? (
          <WakePart ref={wakeButton} node={node} waking={waking} onClick={press}>
            {children}
          </WakePart>
        ) : null,
    };
    const skip = () => closeCover(id, true);
    return (
      <dialog
        ref={screen}
        part={template}
        className="session-screen"
        tabIndex={-1}
        aria-label="Orbis"
        onCancel={(event) => {
          event.preventDefault();
          skip();
        }}
      >
        <output className="session-screen-words">{[step, problem].filter(Boolean).join('. ')}</output>
        <div className="session-screen-stage">
          <PlayContext value={play}>{nodes ? <TemplateView nodes={view} host={host} /> : <PlainScreen cover={cover} />}</PlayContext>
        </div>
        {nodes && over && wake && !hasPart(stays, 'power.wake') ? (
          <div className="session-screen-wake">
            <WakeButton state={waking ? 'waking' : 'asleep'} onWake={wake} />
          </div>
        ) : null}
        {problem && nodes && !says(stays, problem) ? (
          <div part="notice" className="session-screen-problem">
            {problem}
          </div>
        ) : null}
        {leads && !hasAction(stays, 'open-sentinel') ? (
          <button type="button" part="skip" className="session-screen-skip" onClick={toSentinel}>
            Open Sentinel
          </button>
        ) : null}
      </dialog>
    );
  };
}
