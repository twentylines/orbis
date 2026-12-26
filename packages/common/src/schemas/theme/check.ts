import { checkCss, type CheckedCss } from './css.js';
import { checkManifest, folderFile, isId, mergeTokens, placeOfStart, type FolderKind, type ThemeManifest, type WidgetManifest } from './manifest.js';
import { assetPath, createReport, type Message } from './messages.js';
import {
  assetTypes,
  belongsTo,
  data as knownData,
  engineHere,
  limits,
  lists as knownLists,
  suggest,
  templateNames,
  templatesToCome,
  type Engine,
  type TemplateName,
  type TokenName,
  type ValueType,
} from './registry.js';
import { checkTemplate, type TemplateNode, type TemplateOptions } from './template.js';
import { checkLook, usedSource, widgetNames } from './widget-names.js';

export { widgetNames };
export const isDocumentation = (path: string) => /^(?:README|LICEN[CS]E)(?:\.(?:md|txt))?$/i.test(path);

export type Files = ReadonlyMap<string, Uint8Array>;
/**
 * What this Orbis makes of a folder. `different`: made for an older engine, and what that knew and this one does not is left out.
 * Leaving out is always safe, because only checked rules and whole checked templates are passed on.
 */
export type Fit = { state: 'works' | 'different' | 'blocked' | 'newer'; reasons: string[] };
export type CheckedFolder = {
  ok: boolean;
  fit: Fit;
  messages: Message[];
  kind: FolderKind;
  manifest: ThemeManifest | WidgetManifest | null;
  css: string;
  templates: Partial<Record<TemplateName, TemplateNode[]>>;
  /** Only files something refers to. */
  assets: string[];
};
/** What a widget's own source offers, beside what its manifest asks Orbis for. */
export type FolderOptions = Pick<TemplateOptions, 'data' | 'lists'> & { here?: Engine };

/** Checks a whole theme or widget. Plain data in, plain data out: the installer, the live preview, tests and agents all call this. */
/** Where a scheme looks like the standard colours. A rule for dark mode wins over the rules of a scheme before it. */
function sameColours(manifest: ThemeManifest, id: string, css: string): 'both' | 'dark' | null {
  const [standard, own] = [mergeTokens(manifest, null), mergeTokens(manifest, id)];
  const differs = (mode: 'light' | 'dark', names: readonly string[]) =>
    names.some((name) => {
      const [before, after] = [standard, own].map(({ light, dark }) => (mode === 'dark' ? { ...light, ...dark } : light)[name as TokenName]);
      return before !== after;
    });
  const names = [...new Set([standard, own].flatMap(({ light, dark }) => [...Object.keys(light), ...Object.keys(dark)]))];
  const picture = manifest.schemes.some((scheme) => scheme.id === id && scheme.wallpaper && scheme.wallpaper !== manifest.wallpaper);
  if (picture) return null;
  if (!differs('light', names) && !differs('dark', names) && !css.includes(`[scheme="${id}"]`)) return 'both';
  const large = ['background', 'chrome', 'ink', 'surface'];
  const named = css.includes(`[dark][scheme="${id}"]`) || css.includes(`[scheme="${id}"][dark]`);
  return differs('light', large) && css.includes(':root[dark]') && !differs('dark', large) && !named ? 'dark' : null;
}

export function checkFolder(files: Files, options: FolderOptions = {}): CheckedFolder {
  const messages: Message[] = [];
  const kind: FolderKind = files.has('widget.json') && !files.has('theme.json') ? 'widget' : 'theme';
  const note = (file: string, message: string, fix: string, level: 'error' | 'warning' = 'error') =>
    createReport(file, messages)(placeOfStart, message, fix, level);
  const here = options.here ?? engineHere;
  const leftOut: string[] = [];
  let newer = false;
  const result = (values: Partial<CheckedFolder> = {}): CheckedFolder => {
    const errors = messages.filter(({ level }) => level === 'error');
    const ok = !errors.length && Boolean(values.manifest);
    return {
      kind,
      manifest: null,
      css: '',
      templates: {},
      assets: [],
      ...values,
      messages: messages.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.column - b.column),
      ok,
      fit: {
        state: newer ? 'newer' : ok ? (leftOut.length ? 'different' : 'works') : 'blocked',
        reasons: [...new Set(ok ? leftOut : errors.map(({ message }) => message))].slice(0, 5),
      },
    };
  };
  const main = files.get(folderFile(kind));
  if (!main) {
    note('theme.json', 'The folder has no theme.json.', 'Add one with api, id, name and version. A widget has widget.json instead.');
    return result();
  }
  if (files.size > limits.files) {
    note(folderFile(kind), `The folder has more than ${limits.files} files.`, 'Remove files you do not use.');
    return result();
  }
  const read = (path: string) => {
    const contents = files.get(path);
    if (!contents) return null;
    if (contents.byteLength > limits.textBytes) {
      note(path, `This file is larger than ${limits.textBytes / 1024} KB.`, 'Shorten it.');
      return null;
    }
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(contents);
    } catch {
      note(path, 'This file is not saved as UTF-8.', 'Save it again as UTF-8 text.');
      return null;
    }
  };
  const source = read(folderFile(kind));
  const checked = source === null ? null : kind === 'theme' ? checkManifest(source, 'theme', here) : checkManifest(source, 'widget', here);
  const uses = checked?.uses ?? new Map<string, boolean>();
  const absent: string[] = [];
  let bytes = 0;
  const assets = new Set<string>();
  for (const [path, contents] of files) {
    bytes += contents.byteLength;
    if (contents.byteLength > limits.fileBytes) {
      note(path, `This file is larger than ${limits.fileBytes / 1024 / 1024} MB.`, 'Save it smaller, for example as webp.');
      continue;
    }
    if (path.startsWith('assets/')) {
      const problem = checkAsset(path, contents);
      if (problem) note(path, problem[0], problem[1]);
      else assets.add(path);
      continue;
    }
    if (isDocumentation(path)) {
      if (contents.byteLength > limits.textBytes) note(path, `This file is larger than ${limits.textBytes / 1024} KB.`, 'Shorten it.');
      continue;
    }
    if (path === folderFile(kind) || path === `${kind}.css`) continue;
    const template = /^templates\/(.+)\.html$/.exec(path)?.[1];
    const allowed = kind === 'widget' ? ['widget'] : templateNames.filter((name) => name !== 'widget');
    if (kind === 'widget' && path === 'template.html') continue;
    if (template && kind === 'theme' && (allowed as string[]).includes(template)) continue;
    if (template && kind === 'theme' && uses.get(template) === false) {
      absent.push(template);
      continue;
    }
    const near = template ? suggest(template, allowed) : undefined;
    note(
      path,
      'Orbis does not use this file.',
      near
        ? `Did you mean templates/${near}.html?`
        : kind === 'widget'
          ? 'A widget has widget.json, widget.css, template.html and assets.'
          : 'Pictures, fonts and sounds belong in assets.',
      /\.(?:m?js|svg|html?|exe|sh|wasm)$/i.test(path) ? 'error' : 'warning',
    );
  }
  if (bytes > limits.folderBytes)
    note(folderFile(kind), `The folder is larger than ${limits.folderBytes / 1024 / 1024} MB.`, 'Save pictures smaller, for example as webp.');

  if (!checked) return result();
  const { manifest } = checked;
  if (checked.newer) {
    newer = true;
    messages.splice(0, Number.POSITIVE_INFINITY, ...checked.messages);
    return result();
  }
  const older = manifest !== null && manifest.api < here.main;
  messages.push(...checked.messages);
  const add = (found: readonly Message[], fallback = true) => {
    let omitted = false;
    for (const message of found) {
      if (older && fallback && message.compatibility) {
        leftOut.push(message.message);
        messages.push({ ...message, level: 'warning' });
        omitted = true;
      } else messages.push(message);
    }
    return omitted;
  };
  const api = manifest?.api;
  const used = new Set<string>();
  const missing = (path: string) => {
    if (assets.has(path)) return used.add(path);
    if (files.has(path)) return;
    const near = suggest(path, assets);
    note(folderFile(kind), `The file "${path}" is missing.`, near ? `Did you mean "${near}"?` : 'Add it to the folder.');
  };
  if (manifest) {
    manifest.screenshots.forEach(missing);
    checked.spare.forEach(missing);
    if ('sounds' in manifest) {
      if (manifest.icon) missing(manifest.icon);
      for (const path of Object.values(manifest.sounds)) missing(path);
      for (const path of new Set(Object.values(manifest.icons).flatMap(({ small, large }) => [small, large]))) missing(path);
      for (const path of [manifest.wallpaper, ...manifest.schemes.map(({ wallpaper }) => wallpaper)]) if (path) missing(path);
      for (const { font } of [manifest, ...manifest.schemes].flatMap(({ tokens, dark }) => [tokens, dark]))
        if (typeof font === 'string' && assetPath(font)) missing(font);
    }
  }

  const classes = new Set<string>();
  const templates: Partial<Record<TemplateName, TemplateNode[]>> = {};
  const names = manifest && 'sizes' in manifest ? widgetNames(manifest) : null;
  const within = <Entry extends object>(all: Readonly<Record<string, Entry>>, name: TemplateName) =>
    Object.fromEntries(Object.entries(all).filter(([, entry]) => belongsTo(entry, name)));
  for (const name of kind === 'widget' ? (['widget'] as const) : templateNames) {
    const path = name === 'widget' ? 'template.html' : `templates/${name}.html`;
    const text = kind === 'theme' && name === 'widget' ? null : read(path);
    if (text === null) {
      if (kind === 'widget' && !files.has(path)) note(path, 'The widget has no template.html.', 'Add one. It says what the widget shows.');
      continue;
    }
    const template = checkTemplate(text, name, {
      file: path,
      assets,
      ...(api && { api }),
      ...(kind === 'theme' && { uses }),
      data: { ...(names?.data ?? within<{ type: ValueType }>(knownData, name)), ...options.data },
      lists: { ...(names?.lists ?? within<{ fields: Record<string, ValueType> }>(knownLists, name)), ...options.lists },
    });
    if (add(template.messages, kind === 'theme')) continue;
    if (templatesToCome.includes(name))
      note(path, 'This Orbis does not show this template yet.', 'The look of Orbis stays there. The rest of the theme works.', 'warning');
    templates[name] = template.nodes;
    for (const entry of template.classes) classes.add(entry);
    for (const entry of template.assets) used.add(entry);
  }

  for (const name of absent) {
    const path = `templates/${name}.html`;
    const template = checkTemplate(read(path) ?? '', 'shell', { file: path, assets, ...(api && { api }), uses, absent: true });
    messages.push(...template.messages);
    for (const entry of template.classes) classes.add(entry);
    for (const entry of template.assets) used.add(entry);
  }

  if (manifest && 'sizes' in manifest && templates.widget)
    checkLook(
      manifest,
      templates.widget,
      (message, fix) => note('template.html', message, fix),
      (message, fix) => note('widget.json', message, fix),
    );
  if (manifest && 'sizes' in manifest && manifest.source && templates.widget) {
    const { values, picks = {}, lists } = manifest.source;
    const shown = usedSource(manifest.source, templates.widget, manifest.attention);
    const unused = [
      ...Object.keys(values).filter((name) => !Object.hasOwn(shown.values, name)),
      ...Object.keys(picks).filter((name) => !Object.hasOwn(shown.picks ?? {}, name)),
      ...Object.entries(lists).flatMap(([name, { fields }]) =>
        Object.hasOwn(shown.lists, name)
          ? Object.keys(fields).flatMap((field) => (Object.hasOwn(shown.lists[name]?.fields ?? {}, field) ? [] : [`${name}.${field}`]))
          : [name],
      ),
    ];
    for (const name of unused)
      note('widget.json', `Nothing in the widget uses "${name}" of its source.`, 'Remove it. Orbis does not read it.', 'warning');
  }

  let css: CheckedCss | null = null;
  const styles = read(`${kind}.css`);
  if (styles !== null) {
    css = checkCss(styles, {
      file: `${kind}.css`,
      classes,
      assets,
      ...(manifest && 'schemes' in manifest && { schemes: manifest.schemes.map(({ id }) => id) }),
      ...(api && { api }),
      uses,
      ...(manifest && isId(manifest.id) && { id: manifest.id }),
      ...(kind === 'widget' && { scope: `[data-widget="${manifest && isId(manifest.id) ? manifest.id : 'invalid'}"]` }),
    });
    add(css.messages);
    for (const entry of css.assets) used.add(entry);
  }
  if (manifest && 'schemes' in manifest)
    for (const { id, name } of manifest.schemes) {
      const same = sameColours(manifest, id, styles ?? '');
      if (same)
        note(
          'theme.json',
          same === 'both' ? `The colour scheme "${name}" changes nothing.` : `The colour scheme "${name}" changes nothing in dark mode.`,
          same === 'both' ? 'Give it colours in "tokens", or remove it.' : `Give it colours in "dark", or a rule for :root[dark][scheme="${id}"].`,
          'warning',
        );
    }
  for (const path of assets) if (!used.has(path)) note(path, 'Nothing uses this file.', 'Remove it to keep the folder small.', 'warning');
  return result({ manifest, css: css?.css ?? '', templates, assets: [...used].sort() });
}

const ascii = (bytes: Uint8Array, from: number, length: number) => String.fromCharCode(...bytes.subarray(from, from + length));

function checkAsset(path: string, bytes: Uint8Array): [string, string] | null {
  if (!assetPath(path)) return ['The name of this file cannot be used.', 'Use letters, digits, hyphens and dots, without spaces.'];
  const type = path.split('.').at(-1)?.toLowerCase() ?? '';
  if (!Object.hasOwn(assetTypes, type))
    return [
      `Files of the type .${type} are not allowed.`,
      type === 'svg' ? 'Save the picture as png or webp.' : `Use ${Object.keys(assetTypes).join(', ')}.`,
    ];
  const kind = signature(bytes);
  if (kind !== (type === 'jpeg' ? 'jpg' : type))
    return [
      `This is not a .${type} file.`,
      kind ? `Its contents are ${kind}. Rename it to .${kind}.` : 'Save it again with a picture, font or sound program.',
    ];
  const size = imageSize(kind, bytes);
  if (size && (size[0] < 1 || size[1] < 1 || size[0] > limits.imageSide || size[1] > limits.imageSide))
    return [`This picture is ${size[0]} × ${size[1]} pixels.`, `Save it with at most ${limits.imageSide} pixels on each side.`];
  if (['png', 'jpg', 'webp'].includes(kind) && !size) return ['This picture cannot be read.', 'Save it again with a picture program.'];
  return null;
}

function signature(bytes: Uint8Array) {
  if (bytes[0] === 0x89 && ascii(bytes, 1, 3) === 'PNG') return 'png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpg';
  if (ascii(bytes, 0, 4) === 'RIFF') return ascii(bytes, 8, 4) === 'WEBP' ? 'webp' : ascii(bytes, 8, 4) === 'WAVE' ? 'wav' : null;
  if (ascii(bytes, 0, 4) === 'wOF2') return 'woff2';
  if (ascii(bytes, 0, 4) === 'OggS') return 'ogg';
  if (ascii(bytes, 0, 3) === 'ID3' || (bytes[0] === 0xff && ((bytes[1] ?? 0) & 0xe0) === 0xe0)) return 'mp3';
  return null;
}

function imageSize(kind: string, bytes: Uint8Array): [number, number] | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  try {
    if (kind === 'png') return ascii(bytes, 12, 4) === 'IHDR' ? [view.getUint32(16), view.getUint32(20)] : null;
    if (kind === 'webp') {
      const form = ascii(bytes, 12, 4);
      if (form === 'VP8X')
        return [1 + view.getUint16(24, true) + (view.getUint8(26) << 16), 1 + view.getUint16(27, true) + (view.getUint8(29) << 16)];
      if (form === 'VP8L') {
        const packed = view.getUint32(21, true);
        return [1 + (packed & 0x3fff), 1 + ((packed >>> 14) & 0x3fff)];
      }
      return form === 'VP8 ' ? [view.getUint16(26, true) & 0x3fff, view.getUint16(28, true) & 0x3fff] : null;
    }
    if (kind !== 'jpg') return null;
    for (let at = 2; at < bytes.length; ) {
      if (bytes[at] !== 0xff) return null;
      const marker = view.getUint8(at + 1);
      if (marker === 0xff) {
        at++;
        continue;
      }
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return [view.getUint16(at + 7), view.getUint16(at + 5)];
      at += 2 + view.getUint16(at + 2);
    }
    return null;
  } catch {
    return null;
  }
}
