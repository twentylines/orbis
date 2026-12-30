import { useQueryClient } from '@tanstack/react-query';
import i18n from 'i18next';
import { type CSSProperties, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import toast from 'react-hot-toast';
import { useNavigate } from 'react-router';
import { register as createAccount } from '@/api-client';
import { OrbisLogo } from '@/components/orbis-logo/orbis-logo';
import { useStartupComplete } from '@/components/startup/startup-boundary';
import { useUserContext } from '@/context/user-context';
import { useResolvedColourMode } from '@/desktop/colour-mode';
import { presetWallpaperPreviews } from '@/desktop/wallpaper-presets';
import { useBodyMark } from '@/lib/body-mark';
import type { TranslatableError } from '@/types/error.types';
import { useFirstApps } from './first-apps';
import { type Card, type CardsHandle, fallbackName, SetupCards, type SetupValues } from './setup-cards';
import { startEnding } from './setup-ending';
import { finishSetup } from './setup-finish';
import { enterHome, openHome, settledHome } from './setup-landing';
import { lookColours } from './setup-looks';
import { SetupMenu, type Way } from './setup-menu';
import { openSetup, setupStill } from './setup-motion';
import type { Paired } from './setup-pairing';
import { firstProblem } from './setup-rules';
import { changeSetup, setupWorkspace, useSetup } from './setup-session';
import './setup.css';

const said = (error: unknown) => {
  const { message, intlParams } = (error ?? {}) as Partial<TranslatableError>;
  return message ? i18n.t(message, intlParams ?? {}) : 'This did not work';
};
const all: Card[] = ['you', 'server', 'look', 'apps'];
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The first setup, from the account to Home. It stays while the pages behind it change. */
export default function SetupScreen() {
  const { look, register, workspace, covers, step } = useSetup();
  const { isLoggedIn, setupCode, setUserContext, refreshUserContext } = useUserContext();
  const client = useQueryClient();
  const navigate = useNavigate();
  const started = useRef(false);
  started.current = useStartupComplete();
  const migrating = workspace?.origin === 'runtipi';
  const operator = workspace?.operator ?? true;
  const cards = migrating || !operator ? all.slice(1, 3) : all;

  const [values, setValues] = useState<Omit<SetupValues, 'look'>>({
    you: { user: '', password: '', again: '', code: null },
    accepted: '',
    name: fallbackName,
    picture: { device: 'mini', colour: 'blue' },
    apps: [],
  });
  const [open, setOpen] = useState<Card>(register ? 'you' : 'server');
  const [created, setCreated] = useState<string>();
  const [problem, setProblem] = useState('');
  const [trouble, setTrouble] = useState('');
  const [ending, setEnding] = useState(false);
  const [menu, setMenu] = useState(false);
  const [way, setWay] = useState<Way | null>(null);
  const [paired, setPaired] = useState<Paired | null>(null);
  const [painted, setPainted] = useState(look.preset);
  const cardsRef = useRef<CardsHandle>(null);
  const root = useRef<HTMLDivElement>(null);
  const wall = useRef<HTMLDivElement>(null);
  const mark = useRef<HTMLDivElement>(null);
  const row = useRef<HTMLDivElement>(null);
  const actions = useRef<HTMLDivElement>(null);
  const title = useRef<HTMLParagraphElement>(null);
  const account = useRef<Promise<boolean> | null>(null);
  const queued = useRef(new Set<string>());
  const locked = workspace?.username ?? created;
  const coded = setupCode === true && !locked;
  const you = { ...values.you, code: coded ? (values.you.code ?? '') : null };
  const offered = useFirstApps(Boolean(isLoggedIn && workspace && operator && !migrating));
  const mode = useResolvedColourMode(look.mode);
  const { theme, tint } = lookColours(look.preset);
  useBodyMark('orbis-theme', step !== null);

  const change = useCallback(({ look: next, ...rest }: Partial<SetupValues>) => {
    if (next) changeSetup({ look: next });
    if (rest.you || rest.accepted !== undefined) setProblem('');
    setValues((current) => ({ ...current, ...rest }));
  }, []);

  // A server that ran Runtipi keeps its name and look until somebody chooses others.
  const adopted = useRef(false);
  useLayoutEffect(() => {
    if (!workspace || adopted.current) return;
    adopted.current = true;
    const { serverName, preset, mode } = workspace.preferences;
    if (!register && serverName !== 'Server') setValues((current) => (current.name === fallbackName ? { ...current, name: serverName } : current));
    if (workspace.origin === 'runtipi') changeSetup({ look: { preset, mode } });
  }, [workspace, register]);

  // The wallpaper of the next look is ready before it fades in.
  useEffect(() => {
    let current = true;
    const image = new Image();
    image.src = presetWallpaperPreviews[look.preset];
    const show = () => {
      if (current) setPainted(look.preset);
    };
    image.decode().then(show, show);
    return () => {
      current = false;
    };
  }, [look.preset]);

  const ready = register || workspace?.ready === true;
  useEffect(() => {
    if (!ready || covers) return;
    let current = true;
    const image = new Image();
    image.src = presetWallpaperPreviews[look.preset];
    void Promise.race([Promise.allSettled([document.fonts?.ready, image.decode()]), sleep(4000)]).then(() => {
      if (current) changeSetup({ covers: true });
    });
    return () => {
      current = false;
    };
  }, [ready, covers, look.preset]);
  useLayoutEffect(() => {
    if (!covers) return;
    const html = document.documentElement;
    html.dataset.orbisSetup = '';
    if (root.current) openSetup(root.current);
    if (innerWidth >= 1000)
      root.current?.querySelector<HTMLElement>('.setup-card[data-open] :is(input, button[tabindex="0"])')?.focus({ preventScroll: true });
    return () => {
      delete html.dataset.orbisSetup;
    };
  }, [covers]);

  // Another tab finished the setup, or the sign-in ended.
  const held = useRef(false);
  useEffect(() => {
    if (workspace) held.current = true;
    if (!covers || ending || register || workspace) return;
    if (held.current || !isLoggedIn) changeSetup({ covers: false });
  }, [covers, ending, register, workspace, isLoggedIn]);

  const createOnce = () => {
    if (locked) return Promise.resolve(true);
    account.current ??= createAccount({
      body: { username: you.user.trim(), password: you.password, ...(you.code && { setupCode: you.code }) },
      throwOnError: true,
    }).then(
      () => {
        setCreated(values.you.user.trim());
        setUserContext({ isLoggedIn: true, isConfigured: true });
        void refreshUserContext();
        return true;
      },
      (error) => {
        account.current = null;
        setProblem(said(error));
        setWay(null);
        setMenu(false);
        const code = String((error as Partial<TranslatableError> | null)?.message).startsWith('AUTH_ERROR_SETUP_CODE');
        if (code) void refreshUserContext();
        cardsRef.current?.go('you', code ? 'code' : 'user');
        return false;
      },
    );
    return account.current;
  };

  const choose = async (next: Way | null) => {
    if (!next) return setWay(null);
    const missing = locked ? undefined : firstProblem(you, values.accepted);
    if (missing) {
      setMenu(false);
      cardsRef.current?.ask(missing);
      return setProblem(values.you.user || values.you.password ? '' : 'First your name and password');
    }
    if (!(await createOnce())) return;
    try {
      await setupWorkspace(AbortSignal.timeout(30_000));
    } catch (error) {
      return setTrouble(said(error));
    }
    if (next === 'pair') return setWay('pair');
    setMenu(false);
    changeSetup({ step: next });
  };

  const start = async () => {
    const colours = lookColours(look.preset);
    const parts = [mark.current, row.current, actions.current].filter((part) => part !== null);
    const host = root.current;
    const html = document.documentElement;
    setTrouble('');
    setMenu(false);
    const scene = host && title.current && !setupStill() ? startEnding(host, parts, colours, title.current) : null;
    const began = performance.now();
    html.dataset.orbisSetupEnding = '';
    setEnding(true);
    try {
      if (!(await createOnce())) throw new Error('');
      const name = values.name.trim() || fallbackName;
      const apps = (offered.data ?? []).filter(({ urn }) => values.apps.includes(urn));
      const offer = (await setupWorkspace(AbortSignal.timeout(30_000))).offerUpdate;
      const refused = await finishSetup({ name, look, picture: values.picture, apps }, queued.current, client);
      await navigate('/dashboard', { replace: true });
      const logo = await settledHome(() => started.current);
      if (scene && logo && wall.current) {
        const sky = wall.current;
        await scene.land({ logo: logo.getBoundingClientRect(), open: (x, y) => openHome(sky, x, y), land: () => enterHome(logo) });
      } else {
        scene?.stop();
        await sleep(Math.max(0, 600 - (performance.now() - began)));
        delete html.dataset.orbisSetupEnding;
        if (!setupStill()) await host?.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 420, fill: 'forwards' }).finished;
      }
      changeSetup({ covers: false, workspace: null });
      if (refused.length) toast.error(`${refused.join(', ')} could not be installed`);
      if (operator && !migrating) offer();
    } catch (error) {
      scene?.stop();
      delete html.dataset.orbisSetupEnding;
      setEnding(false);
      if (error instanceof Error && !error.message) return;
      setTrouble(said(error));
    }
  };

  const next = () => {
    const missing = locked || !cards.includes('you') ? undefined : firstProblem(you, values.accepted);
    const at = cards.indexOf(open);
    const following = cards[at + 1];
    if (missing && (open === 'you' || !following)) return cardsRef.current?.ask(missing);
    if (!following) return void start();
    cardsRef.current?.go(following);
    if (open === 'you') void createOnce();
  };

  const last = cards.indexOf(open) === cards.length - 1;
  const phase = ending ? 'ending' : step ? 'step' : 'cards';
  return (
    <div
      ref={root}
      className="setup"
      data-mode={mode}
      data-phase={phase}
      data-hidden={covers ? undefined : ''}
      data-cards={cards.length}
      style={{ '--setup-theme': theme, '--setup-tint': tint } as CSSProperties}
    >
      <div ref={wall} className="setup-wall" aria-hidden="true">
        <Wall preset={painted} />
      </div>
      <div className="setup-page" inert={phase !== 'cards' || !covers}>
        <div className="setup-block">
          <div ref={mark} className="setup-mark">
            <OrbisLogo size={34} plain />
            <span>Orbis</span>
          </div>
          <div ref={row} className="setup-row">
            <SetupCards
              ref={cardsRef}
              cards={cards}
              open={open}
              locked={locked}
              values={{ ...values, you, look }}
              offered={{ apps: offered.data ?? [], waiting: !offered.isError }}
              problem={problem}
              pictures={operator}
              onChange={change}
              onOpen={setOpen}
              onNext={next}
            />
          </div>
          <div ref={actions} className="setup-actions">
            {operator && !migrating ? (
              <SetupMenu
                open={menu}
                way={way}
                paired={paired}
                name={values.name.trim() || fallbackName}
                picture={values.picture}
                password={values.you.password}
                onOpen={(value) => {
                  setMenu(value);
                  if (!value) setWay(null);
                }}
                onWay={(value) => void choose(value)}
                onPaired={(other) => {
                  setPaired(other);
                  setWay(null);
                  setMenu(false);
                }}
              />
            ) : null}
            <button type="button" className="setup-next" onClick={next}>
              <Rolling text={last ? 'Start Orbis' : 'Continue'} />
            </button>
            {trouble ? (
              <p className="setup-trouble" role="alert">
                {trouble}
              </p>
            ) : null}
          </div>
        </div>
      </div>
      <div className="setup-step" ref={useCallback((panel: HTMLDivElement | null) => changeSetup({ panel }), [])} />
      <p ref={title} className="setup-title" aria-hidden="true">
        {values.name.trim() || fallbackName}
      </p>
      {ending ? <output className="visually-hidden">Starting Orbis</output> : null}
    </div>
  );
}

/** Keeps the old wallpaper until the next one lies over it. */
function Wall({ preset }: { preset: keyof typeof presetWallpaperPreviews }) {
  const [layers, setLayers] = useState([preset]);
  if (layers.at(-1) !== preset) setLayers([...layers.filter((layer) => layer !== preset), preset].slice(-2));
  return layers.map((layer) => <i key={layer} style={{ backgroundImage: `url(${presetWallpaperPreviews[layer]})` }} />);
}

function Rolling({ text }: { text: string }) {
  const [texts, setTexts] = useState([text]);
  if (texts.at(-1) !== text) setTexts([...texts.filter((entry) => entry !== text), text].slice(-2));
  return texts.map((entry, index) => (
    <span
      key={entry}
      data-gone={index < texts.length - 1 ? '' : undefined}
      data-came={texts.length > 1 && index === texts.length - 1 ? '' : undefined}
      aria-hidden={index < texts.length - 1 || undefined}
    >
      {entry}
    </span>
  ));
}
