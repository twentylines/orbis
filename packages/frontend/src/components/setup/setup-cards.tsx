import { IconCheck, IconEye } from '@tabler/icons-react';
import {
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type Ref,
} from 'react';
import { AppLogo } from '@/components/app-logo/app-logo';
import { paintOf, ServerPicture } from '@/components/server-mark/server-picture';
import { serverColours } from '@runtipi/common/schemas/cluster';
import { presetWallpaperPreviews } from '@/desktop/wallpaper-presets';
import type { FirstApp } from './first-apps';
import { lettersOf, morphSecret, settleSecret } from './secret-morph';
import { Choices } from './setup-choices';
import { lookName, type Picture, setupDevices, setupLooks, setupModes } from './setup-looks';
import { shake } from './setup-motion';
import { hintOf, problemOf, type Secret, secretsOf, type You } from './setup-rules';
import type { SetupLook } from './setup-session';

export type Card = 'you' | 'server' | 'look' | 'apps';
export type SetupValues = { you: You; accepted: string; name: string; picture: Picture; look: SetupLook; apps: string[] };
type FieldName = Secret | 'name';
export type CardsHandle = {
  go: (card: Card, field?: FieldName) => void;
  ask: (field: Secret) => void;
};

const roomBefore: Record<FieldName, string> = { user: 'I’m ', password: '', again: 'Again ', code: 'The code is ', name: '' };
/** What stands behind a field on its line: the full stop, the eye or the tick. */
const roomBehind: Record<FieldName, number> = { user: 18, password: 58, again: 50, code: 18, name: 18 };
export const fallbackName = 'Atlas';

const countOf = (names: string[]) => (names.length === 0 ? 'no\u00a0apps.' : names.length === 1 ? `${names[0]}.` : `${names.length}\u00a0apps.`);

const inkOf = (device: Picture['device']) => {
  const found = setupDevices.find((entry) => entry.device === device);
  return { '--ink-left': found?.left ?? 0, '--ink-right': found?.right ?? 0 } as CSSProperties;
};

export function SetupCards({
  ref,
  cards,
  open,
  locked,
  values,
  offered,
  problem,
  pictures,
  onChange,
  onOpen,
  onNext,
}: {
  ref: Ref<CardsHandle>;
  cards: Card[];
  open: Card;
  /** The account exists already. */
  locked: string | undefined;
  values: SetupValues;
  offered: { apps: FirstApp[]; waiting: boolean };
  problem: string;
  pictures: boolean;
  onChange: (change: Partial<SetupValues>) => void;
  onOpen: (card: Card) => void;
  onNext: () => void;
}) {
  const { you, accepted, name, picture, look, apps } = values;
  const root = useRef<HTMLDivElement>(null);
  const ruler = useRef<HTMLSpanElement>(null);
  const fields = useRef(new Map<FieldName, HTMLInputElement>());
  const [asked, setAsked] = useState<Secret>();
  const [shown, setShown] = useState(false);
  const focus = useRef<{ field?: FieldName | undefined } | null>(null);
  const hint = hintOf(you, accepted, asked);
  const said = problem || hint.text;
  const user = locked ?? you.user.trim();
  const chosenApps = offered.apps.filter(({ urn }) => apps.includes(urn)).map((app) => app.name);

  const fit = useCallback(() => {
    const line = ruler.current;
    if (!line) return;
    for (const [field, input] of fields.current) {
      const blank = input.parentElement;
      const line_ = blank?.parentElement;
      if (!blank || !line_) continue;
      input.style.fontSize = '';
      const size = Number.parseFloat(getComputedStyle(input).fontSize);
      line.style.fontSize = `${size}px`;
      line.textContent = roomBefore[field] || '';
      const padding = Number.parseFloat(getComputedStyle(blank).paddingLeft) * 2;
      const most = line_.clientWidth - line.getBoundingClientRect().width - padding - roomBehind[field];
      line.textContent = input.type === 'password' && input.value ? '•'.repeat(input.value.length) : input.value || input.placeholder;
      const width = Math.ceil(line.getBoundingClientRect().width) + 2;
      if (width > most) input.style.fontSize = `${size * Math.max(0.5, most / width)}px`;
      input.style.width = `${Math.min(width, most)}px`;
      if (width <= most) input.scrollLeft = 0;
    }
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: The fields are as wide as what stands in them.
  useLayoutEffect(fit, [fit, you, name, shown, cards.length]);
  useEffect(() => {
    void document.fonts?.ready.then(fit);
    if (!root.current || typeof ResizeObserver !== 'function') return;
    const observer = new ResizeObserver(fit);
    observer.observe(root.current);
    return () => observer.disconnect();
  }, [fit]);

  const go = useCallback(
    (card: Card, field?: FieldName, keep = true) => {
      if (!name.trim()) onChange({ name: fallbackName });
      if (keep) focus.current = { field };
      onOpen(card);
    },
    [name, onChange, onOpen],
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: Another card takes the focus when it opens.
  useLayoutEffect(() => {
    const wanted = focus.current;
    focus.current = null;
    if (!wanted) return;
    const body = root.current?.querySelector('.setup-card[data-open] .setup-body');
    const target = wanted.field
      ? fields.current.get(wanted.field)
      : (body?.querySelector<HTMLElement>('input') ?? body?.querySelector<HTMLElement>('button[tabindex="0"]'));
    target?.focus({ preventScroll: true });
    if (target instanceof HTMLInputElement && target === fields.current.get('name')) target.select();
  }, [open]);

  const ask = useCallback(
    (field: Secret) => {
      setAsked(field);
      const input = fields.current.get(field);
      if (open === 'you') input?.focus({ preventScroll: true });
      else go('you', field);
      if (input?.parentElement) shake(input.parentElement, open === 'you' ? 0 : 120);
    },
    [open, go],
  );
  useImperativeHandle(ref, () => ({ go, ask }), [go, ask]);

  const type = (field: Secret, value: string) => {
    const input = fields.current.get(field);
    if (input) settleSecret(input);
    const next = { ...you, [field]: value };
    // Half of the second password is not a mistake yet.
    if (asked && (!problemOf(asked, next, accepted) || (asked === 'again' && field === 'again' && next.password.startsWith(value))))
      setAsked(undefined);
    onChange({ you: next });
  };
  const accept = () => {
    onChange({ accepted: you.password });
    setAsked(undefined);
    fields.current.get('again')?.focus({ preventScroll: true });
  };
  const reveal = () => {
    const input = fields.current.get('password');
    const line = ruler.current;
    if (!input || !line) return;
    const pair = [input, fields.current.get('again')].filter((entry) => entry !== undefined);
    const before = pair.map((entry) => lettersOf(entry, line));
    const at = input.selectionStart ?? input.value.length;
    for (const entry of pair) entry.type = shown ? 'password' : 'text';
    fit();
    pair.forEach((entry, index) => {
      const letters = before[index];
      if (letters) morphSecret(entry, letters, line, !shown);
    });
    input.focus({ preventScroll: true });
    input.setSelectionRange(at, at);
    setShown(!shown);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement;
    if (event.key !== 'Enter' || event.nativeEvent.isComposing || target.closest('.setup-lift, .setup-eye, .setup-anyway')) return;
    event.preventDefault();
    const secrets = secretsOf(you);
    const field = secrets.find((entry) => fields.current.get(entry) === target);
    const index = field ? secrets.indexOf(field) : -1;
    if (event.shiftKey) {
      const before = secrets[index - 1];
      const card = cards[cards.indexOf(open) - 1];
      if (index > 0 && before) fields.current.get(before)?.focus({ preventScroll: true });
      else if (card && !(card === 'you' && locked)) go(card);
      return;
    }
    if (field && problemOf(field, you, accepted)) return ask(field);
    const following = secrets[index + 1];
    if (field && following) return fields.current.get(following)?.focus({ preventScroll: true });
    focus.current = {};
    onNext();
  };

  const blank = (field: FieldName, label: string, placeholder: string, value: string, change: (value: string) => void, line = 0) => {
    const secret = field === 'password' || field === 'again';
    const wrong = hint.wrong && hint.field === field && !problem;
    return (
      <label className="setup-blank" data-wrong={wrong || undefined} data-empty={value ? undefined : ''} data-trail={line}>
        <input
          ref={(input) => {
            if (!input) return;
            fields.current.set(field, input);
            return () => void fields.current.delete(field);
          }}
          data-focus-surface="parent"
          name={field === 'user' ? 'username' : field}
          type={secret && !shown ? 'password' : 'text'}
          value={value}
          placeholder={placeholder}
          aria-label={label}
          aria-invalid={wrong}
          aria-describedby={field === 'name' ? undefined : 'setup-hint'}
          maxLength={field === 'name' ? 40 : field === 'code' ? 4 : 128}
          inputMode={field === 'code' ? 'numeric' : undefined}
          autoComplete={field === 'user' ? 'username' : secret ? 'new-password' : field === 'code' ? 'one-time-code' : 'off'}
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          enterKeyHint="next"
          onChange={(event) => change(event.target.value)}
        />
        {secret ? null : <em>.</em>}
      </label>
    );
  };

  const bodies: Record<Card, ReactNode> = {
    you: (
      <>
        <p className="setup-phrase" data-big="" data-coded={you.code === null ? undefined : ''}>
          <span className="setup-line">
            <span data-trail={0}>I’m </span>
            {blank('user', 'Username', 'your name', you.user, (value) => type('user', value))}
          </span>
          <span className="setup-line">
            <span data-trail={1}>My password is</span>
          </span>
          <span className="setup-line">
            {blank('password', 'Password', 'secret', you.password, (value) => type('password', value), 2)}
            <button
              type="button"
              className="setup-eye"
              aria-label="Show password"
              aria-pressed={shown}
              data-on={you.password ? '' : undefined}
              tabIndex={-1}
              onClick={reveal}
            >
              <IconEye size={24} stroke={1.9} aria-hidden="true" />
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path pathLength={1} d="M4 4l16 16" />
              </svg>
            </button>
          </span>
          <span className="setup-line">
            <span data-trail={3}>Again </span>
            {blank('again', 'Password again', 'secret', you.again, (value) => type('again', value), 3)}
            <span className="setup-yes" data-on={problemOf('password', you, accepted) || problemOf('again', you, accepted) ? undefined : ''}>
              <IconCheck size={21} stroke={3} aria-hidden="true" />
            </span>
          </span>
          {you.code === null ? null : (
            <span className="setup-line">
              <span data-trail={4}>The code is </span>
              {blank('code', 'Code on the screen of the server', '0000', you.code, (value) => type('code', value.replace(/\D/g, '')), 4)}
            </span>
          )}
        </p>
        <div className="setup-hint" data-wrong={problem !== '' || hint.wrong || undefined}>
          <span id="setup-hint" aria-live="polite">
            {said}
          </span>
          {hint.canAccept && !problem ? (
            <button type="button" className="setup-anyway" onClick={accept}>
              Use it anyway
            </button>
          ) : null}
        </div>
      </>
    ),
    server: (
      <>
        <p className="setup-phrase">
          <span className="setup-line">This server is called</span>
          <span className="setup-line">{blank('name', 'Server name', 'a name', name, (value) => onChange({ name: value }))}</span>
        </p>
        {pictures ? (
          <>
            <Choices
              label="Picture"
              className="setup-devices"
              columns={4}
              choices={setupDevices.map(({ device, label }) => ({
                key: device,
                label,
                pressed: picture.device === device,
                content: <ServerPicture device={device} colour={picture.colour} />,
              }))}
              onChoose={(key) => onChange({ picture: { ...picture, device: key as Picture['device'] } })}
            />
            <Choices
              label="Colour"
              className="setup-paints"
              columns={8}
              choices={serverColours.map((colour) => ({
                key: colour,
                label: colour.charAt(0).toUpperCase() + colour.slice(1),
                pressed: picture.colour === colour,
                colour: paintOf(colour),
              }))}
              onChoose={(key) => onChange({ picture: { ...picture, colour: key as Picture['colour'] } })}
            />
          </>
        ) : null}
      </>
    ),
    look: (
      <>
        <p className="setup-phrase">
          It looks like <em>{lookName(look.preset)}</em>
        </p>
        <Choices
          label="Look"
          className="setup-looks"
          columns={3}
          choices={setupLooks.map((preset) => ({
            key: preset,
            label: lookName(preset),
            pressed: look.preset === preset,
            content: (
              <>
                <span>
                  <img src={presetWallpaperPreviews[preset]} alt="" />
                  <i>
                    <IconCheck size={14} stroke={3.4} aria-hidden="true" />
                  </i>
                </span>
                {lookName(preset)}
              </>
            ),
          }))}
          onChoose={(key) => onChange({ look: { ...look, preset: key as SetupLook['preset'] } })}
        />
        <div className="setup-modes" data-at={setupModes.findIndex(({ mode }) => mode === look.mode)}>
          <Choices
            label="Display mode"
            className="setup-segments"
            columns={3}
            choices={setupModes.map(({ mode, label }) => ({ key: mode, label, pressed: look.mode === mode, content: label }))}
            onChoose={(key) => onChange({ look: { ...look, mode: key as SetupLook['mode'] } })}
          />
        </div>
      </>
    ),
    apps: (
      <>
        <p className="setup-phrase">
          and starts with <em>{countOf(chosenApps)}</em>
        </p>
        {offered.apps.length ? (
          <Choices
            label="Apps"
            className="setup-apps"
            columns={4}
            several
            choices={offered.apps.map((app) => ({
              key: app.urn,
              label: app.name,
              pressed: apps.includes(app.urn),
              content: (
                <>
                  <span>
                    <AppLogo urn={app.urn} size={60} alt="" />
                    <i>
                      <IconCheck size={14} stroke={3.4} aria-hidden="true" />
                    </i>
                  </span>
                  <b>{app.name}</b>
                </>
              ),
            }))}
            onChoose={(urn) => onChange({ apps: apps.includes(urn) ? apps.filter((entry) => entry !== urn) : [...apps, urn] })}
          />
        ) : offered.waiting ? (
          <output className="setup-apps" data-waiting="" aria-label="Loading apps">
            {Array.from({ length: 12 }, (_, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: The places never change.
              <span key={index} />
            ))}
          </output>
        ) : (
          <p className="setup-none">The Store is not reachable</p>
        )}
      </>
    ),
  };
  const summaries: Record<Card, { picture: ReactNode; text: ReactNode; label: string }> = {
    you: {
      label: 'You',
      picture: user ? <span className="setup-letter">{[...user][0]?.toUpperCase()}</span> : null,
      text: user ? (
        <>
          I’m <em>{user.replace('@', '@\u200b')}.</em>
        </>
      ) : (
        <>
          I’m <em data-faint="">…</em>
        </>
      ),
    },
    server: {
      label: 'Server',
      picture: pictures ? (
        <span className="setup-device" style={inkOf(picture.device)}>
          <ServerPicture {...picture} />
        </span>
      ) : null,
      text: (
        <>
          This server is{'\u00a0'}called <em>{name.trim() || '…'}.</em>
        </>
      ),
    },
    look: {
      label: 'Look',
      picture: <img className="setup-view" src={presetWallpaperPreviews[look.preset]} alt="" />,
      text: (
        <>
          It looks like <em>{lookName(look.preset)}</em>
        </>
      ),
    },
    apps: {
      label: 'Apps',
      picture: chosenApps.length ? (
        <span className="setup-icons">
          {offered.apps
            .filter(({ urn }) => apps.includes(urn))
            .map(({ urn }) => (
              <AppLogo key={urn} urn={urn} size={52} alt="" />
            ))}
        </span>
      ) : null,
      text: (
        <>
          and starts with <em>{countOf(chosenApps)}</em>
        </>
      ),
    },
  };

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: Enter goes on from whatever is focused inside.
    <div ref={root} className="setup-cards" style={{ '--setup-count': cards.length } as CSSProperties} onKeyDown={onKeyDown}>
      {cards.map((card) => {
        const summary = summaries[card];
        const isOpen = card === open;
        const fixed = card === 'you' && locked !== undefined;
        return (
          <section key={card} className="setup-card" aria-label={summary.label} data-open={isOpen ? '' : undefined}>
            {isOpen ? null : (
              <button
                type="button"
                className="setup-lift"
                aria-label={summary.label}
                disabled={fixed}
                onClick={(event) => go(card, undefined, event.detail === 0 || innerWidth >= 1000)}
              />
            )}
            <div className="setup-sum" aria-hidden="true">
              {summary.picture}
              <p>{summary.text}</p>
            </div>
            <div className="setup-body" inert={!isOpen}>
              {bodies[card]}
            </div>
          </section>
        );
      })}
      <span ref={ruler} className="setup-ruler" aria-hidden="true" />
    </div>
  );
}
