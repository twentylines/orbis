import { openSheetPage } from '@/desktop/sheet-pages';
import type { SettingEntry } from './settings-catalogue';

const controls = 'input:not([type="hidden"]):not([disabled]), button:not([disabled]), textarea:not([disabled]), [tabindex="0"]';

export function openSettingReview(root: HTMLElement, entry: SettingEntry, action: string): boolean {
  if (entry.review?.id !== action) return false;
  const target = root.querySelector<HTMLElement>(`[id="${entry.anchor}"]`);
  if (!target || target.closest('[hidden]')) return false;
  const section = target.matches('h1,h2,h3') ? (target.closest('section') ?? target.parentElement ?? target) : target;
  const button = section.querySelector<HTMLButtonElement>(`button[data-setting-review="${entry.review.id}"]`);
  if (!button || button.disabled || button.closest('[hidden]')) return false;
  button.click();
  return true;
}

function findSetting(root: HTMLElement, entry: SettingEntry) {
  const target = root.querySelector<HTMLElement>(`[id="${entry.anchor}"]`);
  if (!target || target.closest('[hidden]')) return;
  const section = target.matches('h1,h2,h3') ? (target.closest('section') ?? target.parentElement ?? target) : target;
  const findLabel = (text: string) => [...section.querySelectorAll('label')].find((label) => label.textContent?.trim().startsWith(text))?.control;
  const labelled = entry.controlLabel
    ? (findLabel(entry.controlLabel) ?? (entry.fallbackControlLabel ? findLabel(entry.fallbackControlLabel) : null))
    : null;
  if (entry.controlLabel && !labelled) return;
  const focus =
    labelled ??
    (entry.focus
      ? section.querySelector<HTMLElement>(entry.focus)
      : section.matches('input,button,textarea')
        ? section
        : section.querySelector<HTMLElement>(controls));
  if (entry.focus && !focus) return;
  const surface = (entry.focus || entry.controlLabel) && focus ? (focus.closest<HTMLElement>('.appearance-range') ?? focus) : section;
  return { target, section, focus, surface };
}

/** What stands above a setting can still load. Until the person does something, the setting stays where it was scrolled to. */
export function holdSetting(root: HTMLElement, entry: SettingEntry): () => void {
  const section = findSetting(root, entry)?.section;
  if (!section || typeof ResizeObserver !== 'function') return () => undefined;
  const life = new AbortController();
  let seen = false;
  const observer = new ResizeObserver(() => {
    if (seen) findSetting(root, entry)?.surface.scrollIntoView({ block: 'start', behavior: 'instant' });
    seen = true;
  });
  for (let parent = section.parentElement; parent && parent !== root; parent = parent.parentElement) observer.observe(parent);
  const stop = () => {
    observer.disconnect();
    life.abort();
    window.clearTimeout(timeout);
  };
  const timeout = window.setTimeout(stop, 5000);
  for (const kind of ['pointerdown', 'wheel', 'touchmove', 'keydown'])
    window.addEventListener(kind, stop, { capture: true, passive: true, signal: life.signal });
  return stop;
}

export function revealSetting(root: HTMLElement, entry: SettingEntry, reduced: boolean): boolean {
  root
    .querySelector(`[id="${entry.anchor}"]`)
    ?.closest('[data-sheet-page][hidden]')
    ?.dispatchEvent(new Event(openSheetPage, { bubbles: true }));
  const found = findSetting(root, entry);
  if (!found) return false;
  const { target, section, focus, surface } = found;
  for (let parent = focus?.parentElement; parent && section.contains(parent); parent = parent.parentElement) {
    if (parent.tagName === 'DETAILS') (parent as HTMLDetailsElement).open = true;
  }
  surface.scrollIntoView({ block: 'start', behavior: reduced ? 'instant' : 'smooth' });
  if (focus) focus.focus({ preventScroll: true });
  else {
    target.tabIndex = -1;
    target.focus({ preventScroll: true });
  }
  return true;
}
