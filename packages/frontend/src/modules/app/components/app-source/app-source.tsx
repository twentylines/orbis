import type { AppSourcesDto } from '@/api-client';
import { getAppOptions, getAppSourcesOptions } from '@/api-client/@tanstack/react-query.gen';
import { SelectionGroup } from '@/components/ui/SelectionGroup/SelectionGroup';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { Link, useLocation, useNavigate } from 'react-router';
import './app-source.css';

export type AppSourceEntry = Pick<AppSourcesDto['sources'][number], 'urn' | 'store'> & Partial<AppSourcesDto['sources'][number]>;

export const storeLabel = (name = '') => name.charAt(0).toUpperCase() + name.slice(1);

const installable = (source: AppSourceEntry) => source.refusal === undefined;

/** The stores a person can really install from. One store is no choice. */
export function sourceChoices<Source extends AppSourceEntry>(sources: Source[], urn: string) {
  const choices = sources.filter(installable);
  return choices.length > 1 && choices.some((source) => source.urn === urn) ? choices : [];
}

function sourcePath(urn: string) {
  const [app = '', store = ''] = urn.split(':');
  return `/app-store/${encodeURIComponent(store)}/${encodeURIComponent(app)}`;
}

const useAppSources = (urn: string) => useQuery({ ...getAppSourcesOptions({ path: { urn } }), retry: false }).data?.sources ?? [];

export function useStoreName(urn: string) {
  const source = useAppSources(urn).find((entry) => entry.urn === urn);
  return storeLabel(source?.store ?? urn.split(':')[1]);
}

export const AppStoreName = ({ urn }: { urn: string }) => useStoreName(urn);

export function AppSourceSwitch({
  sources,
  urn,
  onChoose,
  disabled,
}: {
  sources: AppSourceEntry[];
  urn: string;
  onChoose: (urn: string) => void;
  disabled?: boolean;
}) {
  return (
    <SelectionGroup className="app-source" role="group" aria-label="Store to install from">
      {sources.map((source) => (
        <button
          key={source.urn}
          type="button"
          aria-pressed={source.urn === urn}
          disabled={disabled}
          onClick={() => source.urn !== urn && onChoose(source.urn)}
        >
          <span className="orbis-control-label">{storeLabel(source.store)}</span>
        </button>
      ))}
    </SelectionGroup>
  );
}

let chosen: string | undefined;

/** Lets a person take an app from another store, when more than one store has it and Orbis can install both. */
export function AppSource({ urn }: { urn: string }) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const location = useLocation();
  const control = useRef<HTMLDivElement>(null);
  const sources = useAppSources(urn);
  const choices = sourceChoices(sources, urn);
  const refused = sources.some((source) => source.urn === urn && !installable(source));
  const working = refused ? sources.find(installable) : undefined;
  const others = choices.flatMap((source) => (source.urn === urn ? [] : [source.urn])).join(' ');

  // Every store has its own page, so the control that was used is replaced by the one of the chosen page.
  useEffect(() => {
    if (chosen !== urn || !others) return;
    chosen = undefined;
    control.current?.querySelector<HTMLElement>('[aria-pressed="true"]')?.focus({ preventScroll: true });
  }, [urn, others]);

  useEffect(() => {
    for (const other of others.split(' ').filter(Boolean)) {
      void queryClient.prefetchQuery({ ...getAppOptions({ path: { urn: other } }), staleTime: 15000, retry: false });
    }
  }, [queryClient, others]);

  const sameView = { replace: true, state: location.state, preventScrollReset: true };
  if (working)
    return (
      <Link className="app-source-offer" to={{ pathname: sourcePath(working.urn), search: location.search }} {...sameView}>
        {storeLabel(working.store)} offers this app.
      </Link>
    );
  if (!choices.length) return null;
  return (
    <div ref={control} className="app-source-place">
      <AppSourceSwitch
        sources={choices}
        urn={urn}
        onChoose={(next) => {
          chosen = next;
          void navigate({ pathname: sourcePath(next), search: location.search }, sameView);
        }}
      />
    </div>
  );
}
