import type { Motion, WindowLook } from '@runtipi/common/schemas/theme/manifest';
import type { SoundName } from '@runtipi/common/schemas/theme/registry';
import type { LookPart } from '@runtipi/common/schemas/theme/decides';
import type { DesktopAppearance } from '@runtipi/common/schemas/desktop-appearance';
import { createContext, useContext, useSyncExternalStore } from 'react';
import type { QuestionForm } from '@/components/ui/Dialog/question-form';
import type { ColourMode } from '@/desktop/colour-mode';
import type { CategoryView } from '@/desktop/page-frame';
import type { PageArrangement } from '@/desktop/page-modules';
import type { ComponentType } from 'react';
import type { Cover, SessionTemplate } from './session/session-cover';
import type { LoginScreenProps } from './session/login-screen';
import type { PowerBoxProps } from './shell/power-question';
import type { ThemeBar } from './shell/theme-bar';
import type { ShellProps } from './shell/theme-shell';
import type { ProgressViewProps } from './progress/progress-view';
import type { MessageProps } from './theme-box';
import type { FrameProps } from './workspace/window-parts';
import type { LaneSceneProps } from '../memory-lane/lane-scene';

export type ThemeOfLook = {
  name: string;
  /** From the signed store. A file or a copy can carry any style. */
  isReviewed?: boolean;
  /** Changes whenever other colours apply. */
  identity: string;
  /** Null follows the choice in Settings. */
  mode: ColourMode | null;
  /** What it brings itself, so that the choices of the account for it have no effect. */
  decides: ReadonlySet<LookPart>;
  /** Set when it only has light or only dark colours. */
  only: 'light' | 'dark' | null;
  /** It changes some pieces only. Everything it does not name stays the look of Orbis. */
  keepsOrbis?: true;
  /** The colour variant that was chosen of it. */
  scheme: string | null;
  /** Gives the colours of the theme to everything it does not mention. Answers how to take them back. */
  paint: (root: HTMLElement) => () => void;
  appearance: (personal: DesktopAppearance) => DesktopAppearance;
  /** Null is the plain background colour, undefined leaves the wallpaper of the account. */
  wallpaper?: string | null;
  pages: Partial<Record<string, PageArrangement>>;
  /** Bars, icons and the start menu around the windows. Without it Orbis draws a plain taskbar. */
  shell?: ComponentType<ShellProps>;
  /** The bar above the pages of Orbis, and the menu below them. */
  topbar?: ThemeBar;
  dock?: ThemeBar;
  /** Its own desktop menu goes back to the look of Orbis, so three times Esc does not have to. */
  leaves?: boolean;
  /** The title bar and everything else between the edge of a page window and its page. */
  window?: ComponentType<FrameProps>;
  /** Name, size and bars of its windows, by page, by category or as "app". */
  windows?: Record<string, WindowLook>;
  /** Set when the theme moves things itself. Nothing of Orbis moves then. */
  motion?: Motion;
  /** How Orbis asks. Without it questions open from the button that asked. */
  questions?: QuestionForm;
  /** The box of its questions around something Orbis says in place of a page. */
  message?: ComponentType<MessageProps>;
  /** The box that logs out, restarts or turns off. Without it Orbis draws its own. */
  power?: ComponentType<PowerBoxProps>;
  /** What stands in the window of an operation. Without it Orbis fills it. */
  progress?: ComponentType<ProgressViewProps>;
  /** What stands around the sign-in form. */
  login?: ComponentType<LoginScreenProps>;
  /** What covers the screen while a session, the server or an update begins or ends. */
  screens?: Partial<Record<SessionTemplate, ComponentType<{ cover: Cover }>>>;
  /** Shows that Orbis is suspended, with the button that wakes it. Without it the page leaves for the screen of Orbis. */
  suspended?: () => void;
  /** Where its sounds are. They are only read for an account that wants to hear them. */
  sounds?: Partial<Record<SoundName, string>>;
  /** Its own pictures for icons of widgets, by their name in the contract. */
  icons?: Record<string, { small: string; large: string }>;
  /** How it draws Memory Lane. It gets the moments, the travel and the put-back flow; without it Orbis draws its orbit sky. */
  memoryLane?: ComponentType<LaneSceneProps>;
};
export type Look = {
  id: string;
  /** Pages open as windows, several at once. Otherwise the look only paints. */
  windows: boolean;
  /** Its own design stands around the pages, and one page at a time fills the place it gives them. */
  fills?: true;
  categories: CategoryView | Partial<Record<string, CategoryView>>;
  theme?: ThemeOfLook;
};

let active: Look | null = null;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export function setLook(look: Look | null) {
  if (active === look) return;
  active = look;
  for (const listener of listeners) listener();
}
const read = () => active;
/** A page of a look threw, and Orbis drew its own in its place. */
export const lookBroke = 'orbis-look-broke';
export const currentLook = read;
const none = () => null;
/** The look inside a frame of its own, where it is not the one of the page. */
export const FramedLook = createContext<{ look: Look | null } | null>(null);
export const useLook = () => {
  const framed = useContext(FramedLook);
  const shown = useSyncExternalStore(subscribe, read, none);
  return framed ? framed.look : shown;
};

const ownOf = (look: Look | null) => (look?.theme?.keepsOrbis ? undefined : look?.theme);
/** A theme with a design of its own. One that only changes pieces of Orbis is none. */
export const useOwnTheme = () => ownOf(useLook());
export const currentOwnTheme = () => ownOf(read());

const nothing: ReadonlySet<LookPart> = new Set();
export const useDecided = () => useLook()?.theme?.decides ?? nothing;

let operates = false;
/** Whether this account may open Sentinel, which the way out of a theme then offers. */
export const maySentinel = () => operates;
export function noteOperator(value: boolean) {
  operates = value;
}

let ended = new AbortController();
/** Aborted when the session it was read in is over, so that nothing of one account appears in the next. */
export const lookSession = () => ended.signal;
export function endLookSession() {
  ended.abort();
  ended = new AbortController();
}

const key = 'orbis-look';
const inTab = {
  read: () => {
    try {
      return sessionStorage.getItem(key);
    } catch {
      return null;
    }
  },
  write: (value: string | null) => {
    try {
      if (value === null) sessionStorage.removeItem(key);
      else sessionStorage.setItem(key, value);
    } catch {
      // Without session storage this only holds until the next load.
    }
  },
};
/** Whose choice: the signed-in account, or the server's for everybody who is not signed in. */
export type Who = 'mine' | 'sign-in';
let plain: boolean | 'sign-in' = false;
/** This tab shows the look of Orbis whatever is chosen, until something else is chosen in it. */
export const staysPlain = (who: Who) => plain === true || plain === who;
/** `sign-in` leaves only the look of the sign-in page. The account still gets its own. */
export function stayPlain(value: boolean | 'sign-in') {
  plain = value;
  if (value || inTab.read() === 'default') inTab.write(value === true ? 'default' : value || null);
}

/** An address with ?look=default starts this tab without any theme. ?look=chosen ends that. The plain window workspace has no address, so that no link can put somebody into it. */
function readAddress() {
  if (typeof window === 'undefined') return;
  if (!window.location) return;
  const asked = new URLSearchParams(window.location.search).get('look');
  if (asked === 'default') inTab.write(asked);
  else if (asked === 'chosen') inTab.write(null);
  const look = asked === 'default' ? asked : inTab.read();
  plain = look === 'sign-in' ? look : look !== null;
  if (look === 'windows') active = { id: 'windows', windows: true, categories: { settings: 'windows' } };
}
readAddress();
