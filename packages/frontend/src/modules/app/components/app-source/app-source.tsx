import type { AppSourcesDto } from '@/api-client';
import { getAppOptions, getAppSourcesOptions } from '@/api-client/@tanstack/react-query.gen';
import { SelectionGroup } from '@/components/ui/SelectionGroup/SelectionGroup';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router';
import './app-source.css';

export type AppSourceEntry = Pick<AppSourcesDto['sources'][number], 'urn' | 'store'> & Partial<AppSourcesDto['sources'][number]>;

export const storeLabel = (name = '') => name.charAt(0).toUpperCase() + name.slice(1);

/** The stores a person can really choose from. One store is no choice. */
export function sourceChoices<Source extends AppSourceEntry>(sources: Source[], urn: string) {
  const choices = sources.filter((source) => source.refusal === undefined || source.urn === urn);
  return choices.length > 1 ? choices : [];
}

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
  const { data } = useQuery({ ...getAppSourcesOptions({ path: { urn } }), retry: false });
  const choices = sourceChoices(data?.sources ?? [], urn);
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

  if (!choices.length) return null;
  return (
    <div ref={control} className="app-source-place">
      <AppSourceSwitch
        sources={choices}
        urn={urn}
        onChoose={(next) => {
          const [app = '', store = ''] = next.split(':');
          chosen = next;
          void navigate(
            { pathname: `/app-store/${encodeURIComponent(store)}/${encodeURIComponent(app)}`, search: location.search },
            { replace: true, state: location.state, preventScrollReset: true },
          );
        }}
      />
    </div>
  );
}
