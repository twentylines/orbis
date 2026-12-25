import type { WidgetSize } from '@runtipi/common/schemas/theme/registry';
import { useQuery } from '@tanstack/react-query';
import { ThemeFrame } from '@/modules/themes/theme-frame';
import { usable, useInstalledThemes, useShownTheme } from '@/modules/themes/library/themes-api';
import { readReview } from './widget-files';
import { Fitted, WidgetPreview } from './widget-preview';
import { useWidgetFiles } from './widget-view';
import './widget-library.css';

const wanted: WidgetSize[] = ['medium', 'small', 'large', 'bar'];

/**
 * One version of a draft, drawn with example values in the theme on the screen or in the one that `theme` names ("orbis" is Orbis itself).
 * It brings its height with it before it is loaded, never asks the address of the widget, and approves nothing.
 */
export function WidgetDraftPreview({ id, digest, theme }: { id: string; digest: string; theme?: string }) {
  const review = useQuery({
    queryKey: ['widgets', 'draft', id, digest],
    queryFn: ({ signal }) => readReview(id, signal),
    refetchOnWindowFocus: true,
    retry: false,
  });
  const active = useShownTheme()?.id ?? 'orbis';
  const elsewhere = theme !== undefined && theme !== active;
  const themes = useInstalledThemes();
  const draft = review.data;
  const content = draft?.digest === digest ? draft.content : null;
  const assets = useWidgetFiles(id, digest, content?.assets);
  const size = wanted.find((one) => content?.manifest.sizes.includes(one));
  const found = themes.data?.themes.find((one) => one.id === theme && usable(one));

  const say = (words: string) => <p className="widget-message">{words}</p>;
  const drawn = () => {
    if (review.isError) return say(`The preview could not be loaded. ${review.error.message}`);
    if (!draft) return <output className="orbis-skeleton widget-draft-loading" aria-label="Loading the preview" />;
    if (draft.digest !== digest) return say('This draft was changed since. Open the review to see the newer one.');
    if (!content || !size) return say('This draft has mistakes, so it cannot be drawn yet.');
    const preview = (
      <Fitted>
        <WidgetPreview content={content} assets={assets} sizes={[size]} />
      </Fitted>
    );
    if (!elsewhere) return preview;
    if (theme !== 'orbis' && !found)
      return themes.data ? say('This theme is no longer installed.') : <span className="orbis-skeleton widget-draft-loading" />;
    return (
      <ThemeFrame name={found?.name ?? 'Orbis'} look={found?.look ?? null}>
        {preview}
      </ThemeFrame>
    );
  };
  return (
    <div className="widget-draft">
      {drawn()}
      {content ? (
        <p className="widget-message">
          {content.manifest.source ? 'Example values. Orbis reads the address only after you approve it.' : 'Example values.'}
        </p>
      ) : null}
    </div>
  );
}
