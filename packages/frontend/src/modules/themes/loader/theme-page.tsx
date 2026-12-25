import type { PageName } from '@runtipi/common/schemas/theme/registry';
import type { TemplateNode } from '@runtipi/common/schemas/theme/template';
import { ErrorBoundary } from 'react-error-boundary';
import type { PageArrangement, PageArrangementProps } from '@/desktop/page-modules';
import { createPageArrangement } from '../templates/page-arrangement';

/** A template that breaks is left out alone: the page then draws the arrangement of Orbis. */
export function createThemePage(
  page: PageName,
  nodes: readonly TemplateNode[],
  asset: (path: string) => string | undefined,
  failed: (error: unknown) => void,
): PageArrangement {
  const { View, shows } = createPageArrangement(page, nodes, asset);
  return {
    shows,
    View: (props: PageArrangementProps) => (
      <ErrorBoundary fallback={null} onError={failed}>
        <View {...props} />
      </ErrorBoundary>
    ),
  };
}
