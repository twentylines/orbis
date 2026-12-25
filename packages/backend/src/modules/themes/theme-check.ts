import { type CheckedFolder, checkFolder, type Files } from '@runtipi/common/schemas/theme/check';
import type { ThemeManifest } from '@runtipi/common/schemas/theme/manifest';

export const themeOf = ({ kind, manifest }: CheckedFolder) => (kind === 'theme' ? (manifest as ThemeManifest | null) : null);

/** Addresses below /api/themes that a theme with the same id would share. */
const reserved = ['catalogue', 'check', 'drafts', 'files', 'mine', 'packages', 'publishing', 'reference', 'repair', 'sign-in', 'sounds'];

export function checkTheme(files: Files): CheckedFolder {
  const checked = checkFolder(files);
  const id = themeOf(checked)?.id;
  if (!id || !reserved.includes(id)) return checked;
  const finding = { level: 'error', file: 'theme.json', line: 1, column: 1 } as const;
  return {
    ...checked,
    ok: false,
    messages: [{ ...finding, message: `Orbis uses the id "${id}" itself.`, fix: 'Choose another id.' }, ...checked.messages],
  };
}
