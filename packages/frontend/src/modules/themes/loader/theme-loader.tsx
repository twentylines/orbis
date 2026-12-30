import toast from 'react-hot-toast';
import { NoticeAction } from '@/components/notifications/notice-action';
import { mayLeaveDocument, unsavedInDocument } from '@/desktop/unsaved-document';
import { currentLook, lookSession, maySentinel, setLook, stayPlain, type Look, type Who } from '../active-look';
import { noteChoosing, orbisLook, sendChoice, type LookAddress, type SentChoice, type ThemeChoice } from '../theme-choice';
import { dropOtherFirstScreen, firstScreenIs, forgetFirstScreen, forgetSavedLook, keepFirstScreen } from '../first-screen/first-screen';
import { coverPerson } from '../session/session-cover';
import { loadTheme, type LoadedTheme } from './load-theme';
import { hasTrouble, watchEscape, watchTrouble } from './look-trouble';
import { forgiveStarts, keepsFailing, recordStart } from './start-record';
import { noteAsleep, saveLook } from './saved-look';
import { hideWayBack, showPreview, showWayBack } from './way-back';

const notice = 'orbis-theme';
/** A look that breaks this soon after it was chosen gives way to the one before. */
const probationTime = 4000;
/** The desktop waits this long for pictures that the sign-in page did not need. */
const restTime = 1500;
const reasonOf = (error: unknown) => (error instanceof Error && error.message ? error.message : 'Its files could not be read.');

/** The theme on the screen. Undefined is the look of Orbis. */
let shown: LoadedTheme | undefined;
let whose: Who = 'mine';
let finish: (() => void) | undefined;
/** The choice that is just being put on. */
let wearing: AbortController | undefined;
let probation: { theme: LoadedTheme; goBack: () => void } | undefined;
let previewing: { theme: LoadedTheme; before: LoadedTheme | undefined; goBack: () => void } | undefined;
type Named = ThemeChoice & { look: LookAddress };

const failedPage = (page: string, error: unknown) => {
  console.error(`The page ${page} of this theme broke, so Orbis arranges it.`, error);
  if (probation && probation.theme === shown) return probation.goBack();
  const look = currentLook();
  if (!look?.theme) return;
  const { [page]: _broken, ...pages } = look.theme.pages;
  setLook({ ...look, theme: { ...look.theme, pages } });
};
const failedBar = (bar: 'topbar' | 'dock', error: unknown) => {
  console.error(`The ${bar} of this theme broke, so Orbis draws its own.`, error);
  if (probation && probation.theme === shown) return probation.goBack();
  const look = currentLook();
  if (!look?.theme) return;
  const { [bar]: _broken, ...theme } = look.theme;
  setLook({ ...look, theme });
};
const load = (choice: Named, signal: AbortSignal, complete = false, forSignIn = false) =>
  loadTheme(choice, { signal, complete, forSignIn, before: shown, onPageFailed: failedPage, onBarFailed: failedBar });

/** Whatever was on its way stops when another look is shown or the session ends, and an offer that nobody took goes. */
let waiting = new AbortController();
const whileWanted = (...others: AbortSignal[]) => AbortSignal.any([waiting.signal, lookSession(), ...others]);

let unguard: () => void = () => undefined;
/** The way back is out of sight until a look has trouble or somebody presses Esc three times. */
function guard() {
  unguard();
  hideWayBack();
  unguard = () => undefined;
  if (!shown) return;
  const name = shown.look.theme?.name ?? '';
  if (previewing) return showPreview(name, previewing.goBack);
  const offer = (focus: boolean) => showWayBack({ name, sentinel: maySentinel(), toOrbis: () => void returnToOrbis() }, focus);
  const stops = [
    watchTrouble((trouble) => {
      if (!trouble) hideWayBack();
      else if (probation && probation.theme === shown) probation.goBack();
      else offer(false);
    }),
    ...(shown.look.theme?.leaves && whose === 'mine' ? [] : [watchEscape(() => offer(true))]),
  ];
  unguard = () => {
    for (const stop of stops) stop();
  };
}
/** Puts one look in place of another in a single step: styles first, so that nothing is drawn without them. */
function put(next: LoadedTheme | undefined) {
  waiting.abort();
  waiting = new AbortController();
  const before = shown;
  shown = next;
  const looked = previewing;
  if (looked && looked.theme !== next) {
    previewing = undefined;
    forget(looked.before);
  }
  if (next) dropOtherFirstScreen(next.address.url, next.choice.scheme);
  next?.show();
  if (before !== next) before?.hide();
  setLook(next?.look ?? null);
  guard();
  return before;
}
const forget = (theme: LoadedTheme | undefined) => {
  // Pictures of the look before are still on the screen until React has drawn the next one.
  if (theme && theme !== shown) window.setTimeout(() => theme.dispose(), 1000);
};

/** For the page Sentinel shows while Orbis is suspended. */
async function keepForSuspension() {
  const theme = shown;
  if (!theme || previewing) return;
  noteAsleep(false);
  if (theme.look.theme?.keepsOrbis && !theme.look.theme.suspended) return forgetSavedLook();
  const { address, choice, keep } = theme;
  const root = document.documentElement;
  const { server } = coverPerson();
  const key = JSON.stringify([address.url, choice.scheme, choice.mode, root.dataset.desktopMode, root.lang, server, 1]);
  await saveLook(
    key,
    async () => {
      const { makeSleepScreen } = await import('../first-screen/make-sleep-screen');
      return makeSleepScreen({ ...(await keep()), server });
    },
    () => shown === theme && !previewing,
  );
}

let renewal: number | undefined;
/** The next page of this browser starts with what is on the screen now, before it has loaded anything. */
export function renewFirstScreen(delay = 300) {
  window.clearTimeout(renewal);
  renewal = window.setTimeout(() => void Promise.all([writeFirstScreen(), keepForSuspension()]), delay);
}
async function writeFirstScreen() {
  const theme = shown;
  if (!theme || previewing) return;
  if (theme.look.theme?.keepsOrbis && !theme.look.theme.screens?.startup) return keepFirstScreen(null);
  const { address, choice, first } = theme;
  const key = JSON.stringify([address.url, choice.scheme, choice.mode, document.documentElement.dataset.desktopMode, 2]);
  if (firstScreenIs(key)) return;
  try {
    const { makeFirstScreen } = await import('../first-screen/make-first-screen');
    const screen = await makeFirstScreen(key, { ...first, mode: theme.look.theme?.only ?? choice.mode });
    if (shown === theme) keepFirstScreen(screen);
  } catch (error) {
    // A page that is being left breaks off here as well. The next one makes it then.
    window.setTimeout(() => shown === theme && !firstScreenIs(key) && keepFirstScreen(null), 1000);
    console.error('The first screen of this theme could not be kept.', error);
  }
}

export function hideTheme() {
  wearing?.abort();
  finish = undefined;
  forget(put(undefined));
}

export const tell = (message: string, action?: { label: string; press: () => void }) =>
  toast.error(
    <>
      <p part="notification.text">{message}</p>
      {action ? (
        <NoticeAction
          onClick={() => {
            toast.dismiss(notice);
            action.press();
          }}
        >
          {action.label}
        </NoticeAction>
      ) : null}
    </>,
    { id: notice, duration: action ? Number.POSITIVE_INFINITY : 10_000 },
  );

function offer(message: string, label: string, take: (wanted: AbortSignal) => Promise<void>) {
  const wanted = whileWanted();
  const gone = () => toast.dismiss(notice);
  wanted.addEventListener('abort', gone, { once: true });
  tell(message, {
    label,
    press: () => {
      wanted.removeEventListener('abort', gone);
      if (!wanted.aborted) void take(wanted);
    },
  });
}
const offerLook = (choice: Named, message: string, label: string, retry = false) =>
  offer(message, label, async (wanted) => {
    try {
      const next = await load(choice, AbortSignal.any([wanted, AbortSignal.timeout(20_000)]));
      if (wanted.aborted || !(await mayLeaveDocument()) || wanted.aborted) return next.dispose();
      if (retry) {
        forgiveStarts(choice.look.url);
        finish = recordStart(choice.look.url);
      }
      forget(put(next));
      renewFirstScreen();
    } catch (error) {
      if (!wanted.aborted) tell(`${choice.look.name} could not be shown. ${reasonOf(error)}`);
    }
  });

/** Shows the chosen theme of a new session. `late` says that somebody is already working, so nothing changes under their hands. */
export async function startTheme(choice: ThemeChoice, { who, signal, late }: { who: Who; signal: AbortSignal; late: () => boolean }) {
  whose = who;
  const { look } = choice;
  if (!look) {
    if (!late()) forget(put(undefined));
    if (choice.problem && who === 'mine') tell(`${choice.problem.name} cannot be used, so you see the Orbis look. ${choice.problem.reason}`);
    return;
  }
  const named: Named = { ...choice, look };
  if (shown?.address.url === look.url && shown.choice.scheme === choice.scheme && shown.choice.mode === choice.mode) {
    if (who === 'mine') await Promise.race([shown.whole, pause(restTime)]);
    return guard();
  }
  if (keepsFailing(look.url)) {
    forget(put(undefined));
    forgetFirstScreen();
    return offerLook(named, `Orbis did not finish starting with ${look.name}, so you see the Orbis look.`, 'Try again', true);
  }
  const finished = recordStart(look.url);
  const wanted = whileWanted(signal);
  try {
    const next = await load(named, wanted, false, who === 'sign-in');
    if (late()) {
      finished();
      next.dispose();
      offerLook(named, `${look.name} took longer than usual to load.`, 'Show it');
      return;
    }
    finish = finished;
    forget(put(next));
  } catch (error) {
    finished();
    if (wanted.aborted) return;
    throw error;
  }
}
/** Orbis is ready and drew itself with this look. */
export function finishStart() {
  const done = finish;
  finish = undefined;
  if (done) window.setTimeout(() => requestAnimationFrame(done), 2000);
  renewFirstScreen(1000);
}

export function reportFailedStart(error: unknown) {
  if (shown) hideTheme();
  tell(`Your look could not be loaded, so you see the Orbis look. ${reasonOf(error)}`);
}

/** The workspace of a theme broke. The page goes on in the look of Orbis. */
export function failTheme(error: unknown) {
  const name = shown?.look.theme?.name;
  if (probation && probation.theme === shown) {
    console.error('The look that was just chosen broke.', error);
    return probation.goBack();
  }
  console.error('The look broke, so Orbis shows its own.', error);
  hideTheme();
  forgetFirstScreen();
  if (name) tell(`${name} stopped working, so you see the Orbis look.`, { label: 'Reload Orbis', press: () => void reload() });
}
async function reload() {
  if (await mayLeaveDocument()) window.location.reload();
}

/** Another tab, the assistant, an update or a removal changed the choice. The person's own choice comes at once, unless something here is not saved. */
export async function followChoice(choice: ThemeChoice, { signal }: { who: Who; signal: AbortSignal }) {
  if (wearing || previewing) return;
  const { look } = choice;
  if (!look) {
    if (!shown) return;
    const gone = choice.problem;
    const message = gone ? `${gone.name} cannot be used any more. ${gone.reason}` : 'Your look was changed or removed.';
    if (shown.shape === plainShape || (!gone && !unsavedInDocument())) return void forget(put(undefined));
    return offer(message, 'Use the Orbis look', async (wanted) => {
      if ((await mayLeaveDocument()) && !wanted.aborted) forget(put(undefined));
    });
  }
  if (shown?.address.url === look.url && shown.choice.scheme === choice.scheme && shown.choice.mode === choice.mode) return;
  if (keepsFailing(look.url)) return;
  const next = await load({ ...choice, look }, whileWanted(signal), true);
  const chosen = choice.theme !== shown?.choice.theme && !unsavedInDocument();
  if (next.shape === (shown?.shape ?? plainShape) || chosen) {
    forget(put(next));
    return renewFirstScreen();
  }
  next.dispose();
  offerLook({ ...choice, look }, `${look.name} ${look.version} is ready.`, 'Show it');
}
/** What the look of Orbis is, in the terms of a theme. Changing to it takes nothing off the screen. */
const plainShape = JSON.stringify([false, null, '[]', null]);

/** Goes back to the look of Orbis for good. When that cannot be saved it still holds for this tab. False when somebody stays because of unsaved work. */
export async function returnToOrbis() {
  wearing?.abort();
  if (whose === 'sign-in') {
    stayPlain('sign-in');
    forget(put(undefined));
    return true;
  }
  const session = lookSession();
  if (!(await mayLeaveDocument()) || session.aborted) return false;
  stayPlain(true);
  forget(put(undefined));
  try {
    await sendChoice(orbisLook);
    stayPlain(false);
  } catch (error) {
    tell(`This tab shows the Orbis look. It could not be saved for later: ${reasonOf(error)}`);
  }
  return true;
}

const pause = (time: number) => new Promise((done) => window.setTimeout(done, time));
/** The page was drawn with the look that was just put on. */
const drawn = () => Promise.race([new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))), pause(300)]);

let saving: Promise<unknown> = Promise.resolve();
/** One after the other, so that the last choice is the one that stays. */
function save(choice: SentChoice) {
  const next = saving.then(() => sendChoice(choice));
  saving = next.catch(() => undefined);
  return next;
}

/**
 * Puts a look on and saves it. It is loaded completely first, and one that cannot be used gives way to the look before, with
 * the reason thrown or told. Of several choices the last one counts. Answers whether this one did.
 */
export async function wearLook(choice: Named | (SentChoice & { look: null })): Promise<boolean> {
  wearing?.abort();
  const running = new AbortController();
  wearing = running;
  const session = lookSession();
  const wanted = AbortSignal.any([running.signal, session]);
  try {
    const { look } = choice;
    // Other colours are no reason to forget whether somebody wants the theme light or dark.
    const mode = look && shown?.address.url === look.url ? shown.choice.mode : choice.mode;
    const next = look ? await load({ ...choice, look, mode }, AbortSignal.any([wanted, AbortSignal.timeout(30_000)]), true) : undefined;
    const anew = (next?.shape ?? plainShape) !== (shown?.shape ?? plainShape);
    if (wanted.aborted || (anew && !(await mayLeaveDocument())) || wanted.aborted) {
      next?.dispose();
      return false;
    }
    const before = shown;
    const plainBefore = currentLook();
    const restore = () => {
      if (session.aborted || shown !== next) return false;
      put(before);
      if (!before) setLook(plainBefore);
      forget(next);
      renewFirstScreen(0);
      return true;
    };
    let saved = false;
    let refused: Error | undefined;
    if (next) {
      const goBack = () => {
        probation = undefined;
        noteChoosing(null);
        if (!restore()) return;
        const reason = `${next.look.theme?.name} does not work here, so your look before is back.`;
        if (saved) {
          void save(before?.choice ?? orbisLook).catch(() => undefined);
          tell(reason);
        } else refused = new Error(reason);
      };
      probation = { theme: next, goBack };
    }
    put(next);
    noteChoosing(next?.choice ?? choice);
    session.addEventListener('abort', () => noteChoosing(null), { once: true, signal: running.signal });
    if (next) {
      await drawn();
      if (shown === next && hasTrouble()) {
        await pause(500);
        if (shown === next && hasTrouble()) probation?.goBack();
      }
      if (refused) throw refused;
    }
    if (shown !== next || session.aborted) return false;
    saved = true;
    renewFirstScreen(0);
    try {
      await save(next?.choice ?? choice);
    } catch (error) {
      probation = undefined;
      restore();
      throw error;
    }
    window.setTimeout(() => {
      if (probation?.theme === next) probation = undefined;
      forget(before);
    }, probationTime);
    if (session.aborted || shown !== next) return false;
    stayPlain(false);
    return true;
  } catch (error) {
    if (wanted.aborted) return false;
    throw error;
  } finally {
    if (wearing === running) wearing = undefined;
  }
}

/** Shows a draft until somebody goes back. Nothing is saved. */
export async function previewLook(choice: Named) {
  const session = lookSession();
  const theme = await load(choice, AbortSignal.any([session, AbortSignal.timeout(30_000)]), true);
  if (!(await mayLeaveDocument()) || session.aborted) return theme.dispose();
  const before = shown;
  const plainBefore = currentLook();
  const goBack = async () => {
    if (shown !== theme || !(await mayLeaveDocument()) || shown !== theme) return;
    put(before);
    if (!before) setLook(plainBefore);
    forget(theme);
  };
  previewing = { theme, before, goBack: () => void goBack() };
  put(theme);
}

/** Somebody switched between light and dark. From then on their own setting counts again. */
export function followMode() {
  if (!shown) return;
  shown.choice = { ...shown.choice, mode: null };
  const look = currentLook();
  if (look?.theme) shown.look = { ...look, theme: { ...look.theme, mode: null } } satisfies Look;
  setLook(shown.look);
  renewFirstScreen();
  void sendChoice(shown.choice).catch(() => undefined);
}
