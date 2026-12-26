/** Browsers keep a page silent until somebody presses something in it. What they allow is asked in ways that leave nothing in the console. */
const silence = 'data:audio/wav;base64,UklGRiYAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQIAAAAAAA==';

export async function mayPlayNow(): Promise<boolean> {
  if (navigator.userActivation?.hasBeenActive) return true;
  const { getAutoplayPolicy } = navigator as { getAutoplayPolicy?: (type: string) => string };
  if (getAutoplayPolicy) return getAutoplayPolicy.call(navigator, 'audiocontext') === 'allowed';
  try {
    await new Audio(silence).play();
    return true;
  } catch {
    return false;
  }
}

const unused = 60_000;
let primed: { context: AudioContext; close: number } | undefined;
/** Safari only starts sound within the press itself, and the workspace is not there yet when somebody presses the sign-in button. */
export function primeSound(ahead: string | undefined) {
  const press = (event: Event) => {
    if (primed || !event.isTrusted) return;
    try {
      const context = new AudioContext();
      void context.resume().catch(() => undefined);
      primed = {
        context,
        close: window.setTimeout(
          () =>
            void takePrimedSound()
              ?.close()
              .catch(() => undefined),
          unused,
        ),
      };
    } catch {
      // This browser has no sound.
    }
  };
  if (ahead)
    void fetch(ahead, { credentials: 'same-origin' })
      .then(
        (response) => response.arrayBuffer(),
        () => undefined,
      )
      .catch(() => undefined);
  const presses = ['click', 'keydown', 'touchend'];
  for (const type of presses) document.addEventListener(type, press, true);
  return () => {
    for (const type of presses) document.removeEventListener(type, press, true);
  };
}
export function takePrimedSound() {
  if (!primed) return undefined;
  window.clearTimeout(primed.close);
  const { context } = primed;
  primed = undefined;
  return context.state === 'closed' ? undefined : context;
}

const claimKey = 'orbis-sound';
const tab = Math.random().toString(36).slice(2);
/** The same thing happens in every open window, and one of them says it. */
export function claimSound(event: string) {
  try {
    const [other, name, at] = (localStorage.getItem(claimKey) ?? '').split(' ');
    if (other !== tab && name === event && Date.now() - Number(at) < 1500) return false;
    localStorage.setItem(claimKey, `${tab} ${event} ${Date.now()}`);
  } catch {
    // Without storage every window plays for itself.
  }
  return true;
}
