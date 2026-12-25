import fs from 'node:fs/promises';
import path from 'node:path';
import type { WidgetFiles } from './widget-library.service';

/** The widgets of Orbis are folders like everybody else's, so they show what an own widget can do. */
export async function readBuiltinWidgets(folder: string): Promise<Map<string, WidgetFiles>> {
  const found = new Map<string, WidgetFiles>();
  for (const entry of await fs.readdir(folder, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const names = await fs.readdir(path.join(folder, entry.name));
    found.set(
      entry.name,
      Object.fromEntries(await Promise.all(names.map(async (name) => [name, await fs.readFile(path.join(folder, entry.name, name))]))),
    );
  }
  return found;
}
