import type { Icon } from '@tabler/icons-react';
import type { PageName } from '@runtipi/common/schemas/theme/registry';
import type { WidgetValue } from '@runtipi/common/schemas/widgets';
import { createContext, useContext, type ComponentType, type ReactNode } from 'react';

/** One named piece of a page. The page lists each once; the look of Orbis and every theme arrange the same list. */
export type PageModule<Id extends string = string> = {
  /** The public name without its page: `security` is `settings.security`. */
  id: Id;
  label: string;
  description?: string;
  Icon?: Icon;
  /** False where this account or server does not have it. Nothing then mentions it. */
  available: boolean;
  /** Listed, but it cannot be opened yet. */
  disabled?: boolean;
  /** Its contents begin with their own heading. */
  headed?: boolean;
  /** Somebody has to see it, so it stands on top when a theme leaves it out. */
  urgent?: boolean;
  render: () => ReactNode;
};

export type PageArrangementProps = {
  modules: readonly PageModule[];
  /** The module the address names. */
  current?: string | null;
  /** Shows one module alone. Without it modules only show where they stand. */
  open?: (id: string) => void;
  /** The one module this page is about, when it is drawn for a category alone. */
  about?: string;
  /** Where a module is, when that is not simply a category of the page. */
  address?: (id: string) => string;
  /** The app this page is about, and what is known about it. */
  app?: { urn: string; values: Record<string, WidgetValue | undefined> };
  /** What somebody has to read before anything else on this page. */
  above?: ReactNode;
  /** What only this page can do and knows. An action it cannot do now is undefined. */
  actions?: Record<string, (() => void) | undefined>;
  values?: Record<string, WidgetValue | undefined>;
};
/** The arrangement a theme gives one page. */
export type PageArrangement = {
  View: ComponentType<PageArrangementProps>;
  /** Whether it shows the contents of this module itself instead of a way to open it. */
  shows: (id: string) => boolean;
  /** Whether it has a place of its own for what the address of this module stands for. */
  covers?: (id: string) => boolean;
  /** Its picture for a page, a category or an app. */
  picture?: (name: string, alt: string, classes: string[]) => ReactNode;
};

export const PageArrangementsContext = createContext<Partial<Record<string, PageArrangement>>>({});
/** By page, or by "settings.security" for one of its categories. Null in the look of Orbis: the page then draws its own arrangement. */
export const usePageArrangement = (page: PageName | 'app' | `${PageName}.${string}`): PageArrangement | null =>
  useContext(PageArrangementsContext)[page] ?? null;
