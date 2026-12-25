import { useContext, useEffect, useRef } from 'react';
import { IconPin } from '@tabler/icons-react';
import { AppLogo } from '@/components/app-logo/app-logo';
import { Switch } from '@/components/ui/Switch/Switch';
import type { WorkspacePreferences } from '@/desktop/preferences';
import { ClusterContext } from '@/desktop/cluster-context';
import { pairedPinIsGone, type ClusterServerApps } from '@/desktop/paired-apps';
import { maximumHomePins } from '@/desktop/workspace-apps';
import { homeCards } from '@/modules/widgets/home-cards';

type EditingProps = {
  workspace: WorkspacePreferences;
  save: (next: WorkspacePreferences) => void;
};

export function DashboardEditing({
  workspace,
  save,
  reset,
  addWidget,
}: Pick<EditingProps, 'workspace' | 'save'> & { reset: () => void; addWidget: () => void }) {
  const options = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const dismissOutside = (event: PointerEvent) => {
      const details = options.current;
      if (details?.open && event.target instanceof Node && !details.contains(event.target)) details.open = false;
    };
    document.addEventListener('pointerdown', dismissOutside);
    return () => document.removeEventListener('pointerdown', dismissOutside);
  }, []);
  return (
    <details
      className="workspace-widget-chooser"
      id="workspace-editor"
      ref={options}
      onBlur={(event) => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || !event.currentTarget.open) return;
        event.stopPropagation();
        event.currentTarget.open = false;
        event.currentTarget.querySelector('summary')?.focus();
      }}
    >
      <summary>Layout options</summary>
      <div className="workspace-layout-options orbis-popup-surface" data-state="open">
        {workspace.order.map((id) => (
          <Switch
            key={id}
            label={homeCards[id].label}
            checked={!workspace.hidden.includes(id)}
            onCheckedChange={(checked) =>
              save({ ...workspace, hidden: checked ? workspace.hidden.filter((item) => item !== id) : [...workspace.hidden, id] })
            }
          />
        ))}
        <button
          type="button"
          className="workspace-reset-layout"
          onClick={() => {
            if (options.current) options.current.open = false;
            addWidget();
          }}
        >
          Add widget
        </button>
        <button type="button" className="workspace-reset-layout" onClick={reset}>
          Reset layout
        </button>
        <p>Drag to reorder. Use Space, arrow keys and Enter to reorder with the keyboard.</p>
      </div>
    </details>
  );
}

export function ApplicationEditing({
  workspace,
  apps,
  paired,
  appsReady,
  appsFailed,
  search,
  setSearch,
  chooserOpen,
  setChooserOpen,
  save,
}: EditingProps & {
  apps: { info: { urn: string; name: string } }[];
  paired: ClusterServerApps[];
  appsReady: boolean;
  appsFailed: boolean;
  search: string;
  setSearch: (search: string) => void;
  chooserOpen: boolean;
  setChooserOpen: (open: boolean) => void;
}) {
  const cluster = useContext(ClusterContext);
  const searchInput = useRef<HTMLInputElement>(null);
  const chooser = useRef<HTMLDetailsElement>(null);
  const query = search.trim().toLocaleLowerCase();
  const available = [
    ...apps.map(({ info }) => ({ urn: info.urn, name: info.name, logoUrl: undefined, server: undefined })),
    ...paired.flatMap(({ apps, server }) =>
      apps
        .filter(({ entry }) => entry.info.available)
        .map(({ key, logoUrl, entry }) => ({ urn: key, name: entry.info.name, logoUrl, server: server.name })),
    ),
  ];
  const choices = available.filter(
    ({ urn, name, server }) => !workspace.pinnedApps.includes(urn) && `${name} ${server ?? ''}`.toLocaleLowerCase().includes(query),
  );
  const known = new Set(available.map(({ urn }) => urn));
  const membership = cluster?.isError ? undefined : cluster?.data;
  const missingPins = appsReady
    ? workspace.pinnedApps.filter((urn) => !known.has(urn) && (!urn.includes('/') || pairedPinIsGone(urn, membership, paired)))
    : [];
  return (
    <div className="workspace-app-editing workspace-editor-options">
      <details ref={chooser} className="workspace-app-chooser" open={chooserOpen} onToggle={(event) => setChooserOpen(event.currentTarget.open)}>
        <summary>Add apps</summary>
        <div className="workspace-app-chooser-content" aria-busy={!appsReady && !appsFailed}>
          <label htmlFor="workspace-add-app-search">Find an installed app</label>
          <input
            id="workspace-add-app-search"
            ref={searchInput}
            type="search"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Search apps"
          />
          <div className="workspace-pin-list">
            {choices.map(({ urn, name, logoUrl, server }) => (
              <button
                key={urn}
                type="button"
                disabled={workspace.pinnedApps.length >= maximumHomePins}
                onClick={() => {
                  save({ ...workspace, pinnedApps: [...workspace.pinnedApps, urn] });
                  searchInput.current?.focus({ preventScroll: true });
                }}
              >
                <AppLogo urn={urn} url={logoUrl} size={28} alt="" loading="lazy" startupOptional />
                <span>{server ? `${name} on ${server}` : name}</span>
                <IconPin size={16} aria-hidden="true" />
              </button>
            ))}
          </div>
          {appsFailed ? (
            <p role="alert">Installed apps could not be loaded. Reopen Home to retry.</p>
          ) : appsReady ? (
            choices.length === 0 ? (
              <p>
                {query
                  ? 'No unpinned apps match this search.'
                  : available.length
                    ? 'All installed apps are pinned.'
                    : 'Install an app from the Store before pinning it.'}
              </p>
            ) : null
          ) : (
            <p>Loading installed apps…</p>
          )}
          {workspace.pinnedApps.length >= maximumHomePins ? <p>The saved layout supports up to 512 pins. Unpin an app to add another.</p> : null}
        </div>
      </details>
      {missingPins.length ? (
        <button
          type="button"
          onClick={() => {
            save({ ...workspace, pinnedApps: workspace.pinnedApps.filter((urn) => !missingPins.includes(urn)) });
            chooser.current?.querySelector('summary')?.focus({ preventScroll: true });
          }}
        >
          Remove {missingPins.length} unavailable pin{missingPins.length === 1 ? '' : 's'}
        </button>
      ) : null}
      <Switch label="Show all apps" checked={workspace.showAllApps} onCheckedChange={(showAllApps) => save({ ...workspace, showAllApps })} />
    </div>
  );
}
