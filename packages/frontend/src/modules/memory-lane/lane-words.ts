import type { HistoryMoment, HistorySchedule } from '../history/history-api';
import { formatBackupBytes } from '../system-backups/format-backup';
import type { History, Shape } from './lane-model';

export const size = (bytes: number) => formatBackupBytes(bytes);

const day = 24 * 3600e3;
const startOf = (at: number) => {
  const date = new Date(at);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
};
export const daysAgo = (at: number, now = Date.now()) => Math.round((startOf(now) - startOf(at)) / day);

export const time = (at: number) => new Date(at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
export const shortDate = (at: number) => new Date(at).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
export const weekdayDate = (at: number) => new Date(at).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
export const longDate = (at: number) => new Date(at).toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' });

export function dayLabel(at: number, now = Date.now()) {
  const ago = daysAgo(at, now);
  return ago === 0 ? 'Today' : ago === 1 ? 'Yesterday' : weekdayDate(at);
}
export const dayLabelLower = (at: number, now = Date.now()) => dayLabel(at, now).replace(/^(Today|Yesterday)$/, (word) => word.toLowerCase());

export function greeting(at: number) {
  const hour = new Date(at).getHours();
  return hour < 5 ? 'Good evening' : hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';
}

export function ago(at: number, now = Date.now()) {
  const minutes = Math.max(0, Math.round((now - at) / 60e3));
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.round(hours / 24);
  return days === 1 ? 'yesterday' : `${days} days ago`;
}

export function whyLabel(moment: HistoryMoment, appName: (urn: string) => string) {
  const app = moment.whole ? undefined : moment.apps[0]?.urn;
  if (moment.why === 'update') return app ? `Before updating ${appName(app)}` : 'Before an update';
  if (moment.why === 'before') return app ? `Before restoring ${appName(app)}` : 'Before restoring the server';
  return ({ schedule: 'Scheduled', hand: 'By hand' } as Record<string, string>)[moment.why] ?? 'Saved';
}

export function shapeLabel(shape: Shape, appName: (urn: string) => string) {
  if (shape.whole) return `Whole server · ${shape.apps.length} ${shape.apps.length === 1 ? 'app' : 'apps'}`;
  if (shape.cutShort) return `Cut short · ${shape.apps.length} ${shape.apps.length === 1 ? 'app' : 'apps'} saved`;
  return `${shape.apps.map(appName).join(', ')} only`;
}

export const list = (names: string[]) => (names.length <= 1 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`);

const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
export function scheduleLabel(schedule: HistorySchedule) {
  if (schedule.every === 'never') return 'Schedule off';
  const at = `${String(schedule.hour).padStart(2, '0')}:${String(schedule.minute).padStart(2, '0')}`;
  return schedule.every === 'day' ? `Daily ${at}` : `Weekly · ${weekdays[schedule.day]} ${at}`;
}

export const baseName = (path: string) => path.split('/').filter(Boolean).at(-1) ?? path;

/** What a put back is about: one file or folder, one app, or null for the whole server. */
export function restoreSubject(appName: (urn: string) => string, app: string | null | undefined, path?: string | null) {
  if (!app) return null;
  return path ? `${baseName(path)} from ${appName(app)}` : appName(app);
}

/** The server's zone when its clock differs from this browser's, otherwise null. Schedules are kept in the server's clock. */
export function serverClock(zone: History['zone'], at = Date.now()) {
  if (!zone || zone.offsetMinutes === -new Date(at).getTimezoneOffset()) return null;
  return zone.name && !zone.name.startsWith('Etc/') ? zone.name : utcLabel(zone.offsetMinutes);
}

export function utcLabel(offset: number) {
  if (offset === 0) return 'UTC';
  const hours = Math.floor(Math.abs(offset) / 60);
  const minutes = Math.abs(offset) % 60;
  return `UTC${offset < 0 ? '−' : '+'}${hours}${minutes ? `:${String(minutes).padStart(2, '0')}` : ''}`;
}

export function nextLabel(next: number, now = Date.now()) {
  const ahead = -daysAgo(next, now);
  if (ahead === 0) return `today ${time(next)}`;
  if (ahead === 1) return new Date(next).getHours() < 6 ? `tonight ${time(next)}` : `tomorrow ${time(next)}`;
  return `${weekdayDate(next)} ${time(next)}`;
}

/** A recovery key as Orbis writes it, seven groups of four, also when it was typed or copied without the dashes. */
export function recoveryKeyText(typed: string) {
  const letters = typed.replace(/[^0-9a-z]/gi, '').toUpperCase();
  return letters.length === 28 ? (letters.match(/.{4}/g) ?? []).join('-') : typed.trim();
}
