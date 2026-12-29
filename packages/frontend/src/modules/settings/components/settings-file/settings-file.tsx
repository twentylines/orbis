import './settings-file.css';
import type { WidgetPlaces } from '@runtipi/common/schemas/widgets';
import { useQueryClient } from '@tanstack/react-query';
import { type RefObject, useId, useRef, useState } from 'react';
import toast from 'react-hot-toast';
import { Button } from '@/components/ui/Button';
import { Checkbox } from '@/components/ui/Checkbox/Checkbox';
import { AnchoredDialogContent } from '@/components/ui/Dialog/AnchoredDialogContent';
import { Dialog, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { type DesktopPreferences, useDesktopPreferences } from '@/desktop/preferences';
import { sendWallpaper } from '@/desktop/wallpaper-upload';
import { refusal, requestJson } from '@/lib/dashboard-json';
import { dashboardFetch } from '@/lib/dashboard-session-transport';
import { saveFile } from '@/lib/save-file';
import { type InstalledTheme, ThemeRefused, themeRequests, themesKey, useInstalledThemes } from '@/modules/themes/library/themes-api';
import { placesKey } from '@/modules/widgets/widget-data';
import {
  packed,
  preferencesFrom,
  readSettingsFile,
  type SettingsContents,
  type SettingsPart,
  settingsFileLimit,
  settingsParts,
  unpacked,
  writeSettingsFile,
} from '../../helpers/settings-file';
import { SettingRow } from '../setting-rows/setting-rows';

const parts: Record<SettingsPart, [label: string, detail: string]> = {
  look: ['Look', 'Colours, wallpaper and text size'],
  home: ['Home', 'Layout, widgets and windows'],
};
const readPlaces = () => requestJson('/api/widgets/places', { timeout: 20_000, refused: refusal }) as Promise<WidgetPlaces>;

type Item = { id: string; label: string; detail: string };
const partItems = (known: readonly SettingsPart[]): Item[] => known.map((id) => ({ id, label: parts[id][0], detail: parts[id][1] }));

function Choices({
  anchor,
  title,
  action,
  items,
  usual,
  run,
  onDone,
}: {
  anchor: RefObject<HTMLElement | null>;
  title: string;
  action: string;
  items: Item[];
  usual: readonly string[];
  run: (chosen: ReadonlySet<string>) => Promise<void>;
  onDone: () => void;
}) {
  const form = useId();
  const [chosen, setChosen] = useState<ReadonlySet<string>>(() => new Set(usual));
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  return (
    <AnchoredDialogContent anchor={anchor} topLayer={false} size="sm" closeDisabled={busy} aria-describedby={undefined}>
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
      </DialogHeader>
      <form
        id={form}
        className="modal-body settings-file-form"
        onSubmit={async (event) => {
          event.preventDefault();
          if (busy || !chosen.size) return;
          setBusy(true);
          setProblem('');
          try {
            await run(chosen);
            onDone();
          } catch (error) {
            setProblem(error instanceof Error && error.message ? error.message : 'That did not work.');
          } finally {
            setBusy(false);
          }
        }}
      >
        {items.map(({ id, label, detail }) => (
          <Checkbox
            key={id}
            className="settings-file-choice"
            checked={chosen.has(id)}
            disabled={busy}
            label={
              <>
                <strong>{label}</strong>
                <small>{detail}</small>
              </>
            }
            onCheckedChange={(checked) => setChosen(new Set(checked ? [...chosen, id] : [...chosen].filter((one) => one !== id)))}
          />
        ))}
        {problem ? <p role="alert">{problem}</p> : null}
      </form>
      <DialogFooter>
        <Button type="submit" form={form} intent="primary" loading={busy} disabled={!chosen.size}>
          {action}
        </Button>
      </DialogFooter>
    </AnchoredDialogContent>
  );
}

const themeItem = (id: string) => `theme:${id}`;

/** The small things as a file: how Orbis looks, what is on Home, and themes. */
export function SettingsFile() {
  const { preferences, commit } = useDesktopPreferences();
  const client = useQueryClient();
  const { data } = useInstalledThemes();
  const themes = data?.themes ?? [];
  const exportButton = useRef<HTMLButtonElement>(null);
  const importButton = useRef<HTMLButtonElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const [exporting, setExporting] = useState(false);
  const [file, setFile] = useState<SettingsContents | null>(null);
  const [importing, setImporting] = useState(false);
  const [problem, setProblem] = useState('');

  const write = async (chosen: ReadonlySet<string>) => {
    const { wallpaperImage } = preferences.appearance;
    const [widgets, wallpaper, files] = await Promise.all([
      chosen.has('home') ? readPlaces().then(({ places }) => places) : {},
      chosen.has('look') && wallpaperImage && preferences.wallpaperMode === 'custom'
        ? dashboardFetch('/api/desktop-preferences/wallpaper', { credentials: 'include' }).then(async (response) => {
            if (!response.ok) throw await refusal(response);
            return packed('wallpaper', await response.blob());
          })
        : null,
      Promise.all(
        themes
          .filter(({ id }) => chosen.has(themeItem(id)))
          .map(async (theme) => ({
            id: theme.id,
            name: theme.name,
            version: theme.version,
            file: await packed(...(await themeRequests.pack(theme))),
          })),
      ),
    ]);
    const known = settingsParts.filter((part) => chosen.has(part));
    saveFile(
      `orbis-settings-${new Date().toLocaleDateString('sv')}.json`,
      writeSettingsFile({
        parts: known,
        preferences: known.length ? { ...preferences, appearance: { ...preferences.appearance, wallpaperImage: null } } : null,
        widgets,
        wallpaper,
        themes: files,
      }),
    );
  };

  const open = async (picked?: File) => {
    if (!picked) return;
    setProblem('');
    try {
      if (picked.size > settingsFileLimit) throw new Error('This file is too large.');
      const contents = readSettingsFile(await picked.text());
      if (!contents.parts.length && !(contents.themes.length && data?.manage)) throw new Error('There is nothing in this file you can import.');
      setFile(contents);
      setImporting(true);
    } catch (error) {
      setProblem(error instanceof Error ? error.message : 'This file could not be read.');
    }
  };

  const take = async (contents: SettingsContents, chosen: ReadonlySet<string>) => {
    const signal = AbortSignal.timeout(300_000);
    const wanted = settingsParts.filter((part) => chosen.has(part) && contents.parts.includes(part));
    const preferencesWith = (saved: DesktopPreferences, wallpaper: string | null) => preferencesFrom(preferences, saved, wanted, wallpaper);
    if (contents.preferences) preferencesWith(contents.preferences, null);
    for (const theme of contents.themes.filter(({ id }) => chosen.has(themeItem(id)))) {
      const sent = unpacked(theme.file);
      await themeRequests.add(sent).catch((error) => {
        if (!(error instanceof ThemeRefused && error.installed)) throw error;
        return themeRequests.add(sent, error.installed.digest);
      });
    }
    await client.invalidateQueries({ queryKey: themesKey });
    if (!contents.preferences || !wanted.length) return;
    if (chosen.has('home') && Object.keys(contents.widgets).length) {
      const { revisions } = await readPlaces();
      for (const [place, body] of Object.entries(contents.widgets))
        await requestJson(`/api/widgets/places/${place}`, {
          method: 'PUT',
          body,
          ifMatch: revisions[place as keyof typeof revisions],
          timeout: 20_000,
          refused: refusal,
        });
      await client.invalidateQueries({ queryKey: placesKey });
    }
    const wallpaper = chosen.has('look') && contents.wallpaper ? await sendWallpaper(unpacked(contents.wallpaper), signal, () => undefined) : null;
    await commit(preferencesWith(contents.preferences, wallpaper));
  };

  const offered: Item[] = file
    ? [
        ...partItems(file.parts),
        ...(data?.manage ? file.themes : []).map(({ id, name, version }) => {
          const here: InstalledTheme | undefined = themes.find((theme) => theme.id === id);
          return { id: themeItem(id), label: name, detail: here ? `Theme ${version}, replaces ${here.version}` : `Theme ${version}` };
        }),
      ]
    : [];
  return (
    <SettingRow
      id="setting-settings-file"
      label="Settings and themes"
      detail="Look, Home and themes as a file"
      problem={
        problem ? (
          <p className="setting-row-problem" role="alert">
            {problem}
          </p>
        ) : null
      }
    >
      <Button ref={exportButton} type="button" variant="outline" onClick={() => setExporting(true)}>
        Export
      </Button>
      <Button ref={importButton} type="button" variant="outline" onClick={() => picker.current?.click()}>
        Import
      </Button>
      <input
        ref={picker}
        type="file"
        accept="application/json,.json"
        aria-label="Settings file"
        hidden
        onChange={(event) => {
          void open(event.target.files?.[0]);
          event.target.value = '';
        }}
      />
      <Dialog open={exporting} onOpenChange={setExporting}>
        <Choices
          anchor={exportButton}
          title="Export"
          action="Export"
          items={[
            ...partItems(settingsParts),
            ...themes.map(({ id, name, version }) => ({ id: themeItem(id), label: name, detail: `Theme ${version}` })),
          ]}
          usual={[...settingsParts, ...themes.filter(({ source }) => source === 'file').map(({ id }) => themeItem(id))]}
          run={write}
          onDone={() => setExporting(false)}
        />
      </Dialog>
      <Dialog open={importing} onOpenChange={setImporting}>
        {file ? (
          <Choices
            anchor={importButton}
            title="Import"
            action="Import"
            items={offered}
            usual={offered.map(({ id }) => id)}
            run={(chosen) => take(file, chosen)}
            onDone={() => {
              setImporting(false);
              toast.success('Imported');
            }}
          />
        ) : null}
      </Dialog>
    </SettingRow>
  );
}
