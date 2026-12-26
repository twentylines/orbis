import toast from 'react-hot-toast';
import { Button } from '@/components/ui/Button';
import { mayLeaveDocument, unsavedInDocument } from '@/desktop/unsaved-document';
import { currentLook, lookSession, maySentinel, setLook, stayPlain, type Look, type Who } from '../active-look';
import { orbisLook, sendChoice, type LookAddress, type SentChoice, type ThemeChoice } from '../theme-choice';
import { loadTheme, type LoadedTheme } from './load-theme';
import { forgiveStarts, keepsFailing, recordStart } from './start-record';
import { saveLook } from './saved-look';
import { askToKeep, hideWayBack, showWayBack } from './way-back';

const notice = 'orbis-theme';
const trialSeconds = 20;
const reasonOf = (error: unknown) => (error instanceof Error && error.message ? error.message : 'Its files could not be read.');

/** The theme on the screen. Undefined is the look of Orbis. */
let shown: LoadedTheme | undefined;
let whose: Who = 'mine';
let finish: (() => void) | undefined;
let trial: AbortController | undefined;
type Named = ThemeChoice & { look: LookAddress };

const failedPage = (page: string, error: unknown) => {
  console.error(`The page ${page} of this theme broke, so Orbis arranges it.`, error);
  const look = currentLook();
  if (!look?.theme) return;
  const { [page]: _broken, ...pages } = look.theme.pages;
  setLook({ ...look, theme: { ...look.theme, pages } });
};
const load = (choice: Named, signal: AbortSignal, complete = false) =>
  loadTheme(choice, { signal, complete, before: shown, onPageFailed: failedPage });

/** Whatever was on its way stops when another look is shown or the session ends, and an offer that nobody took goes. */
let waiting = new AbortController();
const whileWanted = (...others: AbortSignal[]) => AbortSignal.any([waiting.signal, lookSession(), ...others]);

function guard() {
  if (shown)
    showWayBack({
      name: shown.look.theme?.name ?? '',
      sentinel: maySentinel(),
      mark: shown.placesWayBack && whose === 'mine',
      toOrbis: () => void returnToOrbis(),
    });
  else hideWayBack();
}
/** Puts one look in place of another in a single step: styles first, so that nothing is drawn without them. */
function put(next: LoadedTheme | undefined) {
  waiting.abort();
  waiting = new AbortController();
  const before = shown;
  shown = next;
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
function keepForSuspension() {
  if (!shown || trial) return;
  const { address, choice, keep } = shown;
  const background = getComputedStyle(document.documentElement).getPropertyValue('--theme-background').trim();
  void saveLook(whose, JSON.stringify([address.url, choice.scheme, choice.mode]), background, keep);
}

export function hideTheme() {
  trial?.abort();
  finish = undefined;
  forget(put(undefined));
}

export const tell = (message: string, action?: { label: string; press: () => void }) =>
  toast.error(
    <>
      <p>{message}</p>
      {action ? (
        <Button
          variant="outline"
          onClick={() => {
            toast.dismiss(notice);
            action.press();
          }}
        >
          {action.label}
        </Button>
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
  if (shown?.address.url === look.url && shown.choice.scheme === choice.scheme) return guard();
  if (keepsFailing(look.url)) {
    forget(put(undefined));
    return offerLook(named, `Orbis did not finish starting with ${look.name}, so you see the Orbis look.`, 'Try again', true);
  }
  const finished = recordStart(look.url);
  const wanted = whileWanted(signal);
  try {
    const next = await load(named, wanted);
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
  window.setTimeout(keepForSuspension, 1000);
}

export function reportFailedStart(error: unknown) {
  if (shown) hideTheme();
  tell(`Your look could not be loaded, so you see the Orbis look. ${reasonOf(error)}`);
}

/** The workspace of a theme broke. The page goes on in the look of Orbis. */
export function failTheme(error: unknown) {
  const name = shown?.look.theme?.name;
  console.error('The look broke, so Orbis shows its own.', error);
  hideTheme();
  if (name) tell(`${name} stopped working, so you see the Orbis look.`, { label: 'Reload Orbis', press: () => void reload() });
}
async function reload() {
  if (await mayLeaveDocument()) window.location.reload();
}

/** Another tab, an update or a removal changed the choice. The look on the screen is complete in this tab, so nothing has to hurry. */
export async function followChoice(choice: ThemeChoice, { signal }: { who: Who; signal: AbortSignal }) {
  if (trial) return;
  const { look } = choice;
  if (!look) {
    if (!shown) return;
    const gone = choice.problem;
    const message = gone ? `${gone.name} cannot be used any more. ${gone.reason}` : 'Your look was changed or removed.';
    if (shown.shape === plainShape) return void forget(put(undefined));
    return offer(message, 'Use the Orbis look', async (wanted) => {
      if ((await mayLeaveDocument()) && !wanted.aborted) forget(put(undefined));
    });
  }
  if (shown?.address.url === look.url && shown.choice.scheme === choice.scheme && shown.choice.mode === choice.mode) return;
  if (keepsFailing(look.url)) return;
  const next = await load({ ...choice, look }, whileWanted(signal), true);
  if (next.shape === (shown?.shape ?? plainShape)) return void forget(put(next));
  next.dispose();
  offerLook({ ...choice, look }, `${look.name} ${look.version} is ready.`, 'Show it');
}
/** What the look of Orbis is, in the terms of a theme. Changing to it takes nothing off the screen. */
const plainShape = JSON.stringify([false, null, '[]', null]);

/** Goes back to the look of Orbis for good. When that cannot be saved it still holds for this tab. False when somebody stays because of unsaved work. */
export async function returnToOrbis() {
  if (trial) {
    trial.abort();
    return false;
  }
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

/**
 * Tries a look and keeps it only when somebody says so. It is loaded completely first; if saving fails, restoration waits for edits and
 * the reason is thrown. Answers whether it was kept.
 */
export async function tryLook(choice: Named | (SentChoice & { look: null }), preview = false): Promise<boolean> {
  if (trial) return false;
  const running = new AbortController();
  trial = running;
  const before = shown;
  const plainBefore = currentLook();
  const session = lookSession();
  try {
    const next = choice.look
      ? await load({ ...choice, look: choice.look }, AbortSignal.any([running.signal, session, AbortSignal.timeout(30_000)]), true)
      : undefined;
    if (!(await mayLeaveDocument()) || session.aborted || running.signal.aborted) {
      next?.dispose();
      return false;
    }
    const restore = async () => {
      const active = () => !session.aborted && shown === next;
      if (!active() || !(await mayLeaveDocument()) || !active()) {
        forget(before);
        if (active()) guard();
        return;
      }
      put(before);
      if (!before) setLook(plainBefore);
      forget(next);
    };
    put(next);
    if (next) {
      const kept = await askToKeep({
        preview,
        name: next.look.theme?.name ?? '',
        seconds: trialSeconds,
        waits: unsavedInDocument,
        signal: AbortSignal.any([running.signal, session]),
      });
      if (preview || !kept) {
        await restore();
        return false;
      }
    }
    if (preview) return false;
    try {
      await sendChoice(choice);
    } catch (error) {
      await restore();
      throw error;
    }
    forget(before);
    if (session.aborted) return false;
    stayPlain(false);
    if (shown === next) guard();
    return true;
  } finally {
    trial = undefined;
    if (shown && !session.aborted) window.setTimeout(keepForSuspension, 1000);
  }
}

/** Somebody switched between light and dark. From then on their own setting counts again. */
export function followMode() {
  if (!shown) return;
  shown.choice = { ...shown.choice, mode: null };
  const look = currentLook();
  if (look?.theme) shown.look = { ...look, theme: { ...look.theme, mode: null } } satisfies Look;
  setLook(shown.look);
  void sendChoice(shown.choice).catch(() => undefined);
}
