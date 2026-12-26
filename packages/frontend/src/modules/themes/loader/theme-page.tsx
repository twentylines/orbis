import type { TemplateNode } from '@runtipi/common/schemas/theme/template';
import { ErrorBoundary } from 'react-error-boundary';
import type { PageArrangement, PageArrangementProps } from '@/desktop/page-modules';
import { createPictures, type Icons } from '../shell/pictures';
import { createPageArrangement } from '../templates/page-arrangement';

/** A template that breaks is left out alone: the page then draws the arrangement of Orbis. */
export function createThemePage(
  page: string,
  nodes: readonly TemplateNode[],
  asset: (path: string) => string | undefined,
  icons: Icons,
  failed: (error: unknown) => void,
): PageArrangement {
  const { View, ...rest } = createPageArrangement(page, nodes, asset, createPictures(icons, asset));
  return {
    ...rest,
    View: (props: PageArrangementProps) => (
      <ErrorBoundary fallback={null} onError={failed}>
        <View {...props} />
      </ErrorBoundary>
    ),
  };
}
