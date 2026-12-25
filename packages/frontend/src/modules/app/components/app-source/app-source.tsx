import type { AppSourcesDto } from '@/api-client';
import { getAppOptions, getAppSourcesOptions } from '@/api-client/@tanstack/react-query.gen';
import { Select, SelectContent, SelectItem, SelectTrigger } from '@/components/ui/Select/Select';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router';
import './app-source.css';

export type AppSourceEntry = Pick<AppSourcesDto['sources'][number], 'urn' | 'store'> & Partial<AppSourcesDto['sources'][number]>;

export function AppSourceSelect({
  sources,
  urn,
  onChoose,
  onOpen,
  disabled,
}: {
  sources: AppSourceEntry[];
  urn: string;
  onChoose: (urn: string) => void;
  onOpen?: () => void;
  disabled?: boolean;
}) {
  return (
    <Select value={urn} onValueChange={onChoose} onOpenChange={(open) => open && onOpen?.()} disabled={disabled}>
      <SelectTrigger fitContent className="app-source" aria-label="Choose the store for this app">
        {sources.find((source) => source.urn === urn)?.store}
      </SelectTrigger>
      <SelectContent className="app-source-menu">
        {sources.map((source) => {
          const detail = source.refusal ?? [source.installed ? 'Installed' : '', source.version].filter(Boolean).join(' · ');
          return (
            <SelectItem key={source.urn} value={source.urn}>
              <span className="app-source-option">
                <span>{source.store}</span>
                {detail ? <small>{detail}</small> : null}
              </span>
            </SelectItem>
          );
        })}
      </SelectContent>
    </Select>
  );
}

let chosen: string | undefined;

/** Names the store of an app, and lets a person look at the same app in another store. */
export function AppSource({ urn, storeId }: { urn: string; storeId?: string }) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const location = useLocation();
  const control = useRef<HTMLSpanElement>(null);
  const { data } = useQuery({ ...getAppSourcesOptions({ path: { urn } }), retry: false });
  const sources = data?.sources ?? [];
  const offered = sources.length > 1;

  // Every source has its own page, so the control that was used is replaced by the one of the chosen page.
  useEffect(() => {
    if (chosen !== urn || !offered) return;
    chosen = undefined;
    control.current?.querySelector('button')?.focus({ preventScroll: true });
  }, [urn, offered]);

  if (!offered) return storeId;
  return (
    <span ref={control}>
      <AppSourceSelect
        sources={sources}
        urn={urn}
        onOpen={() => {
          for (const source of sources) {
            if (source.urn !== urn)
              void queryClient.prefetchQuery({ ...getAppOptions({ path: { urn: source.urn } }), staleTime: 15000, retry: false });
          }
        }}
        onChoose={(next) => {
          if (next === urn) return;
          const [app = '', store = ''] = next.split(':');
          chosen = next;
          void navigate(
            { pathname: `/app-store/${encodeURIComponent(store)}/${encodeURIComponent(app)}`, search: location.search },
            { replace: true, state: location.state, preventScrollReset: true },
          );
        }}
      />
    </span>
  );
}
