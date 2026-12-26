import { useQuery } from '@tanstack/react-query';
import { Navigate } from 'react-router';
import { getInstalledAppsOptions, getLinksOptions } from '@/api-client/@tanstack/react-query.gen';
import { Button } from '@/components/ui/Button';
import { usePageFrame } from '@/desktop/page-frame';
import { usePageArrangement, type PageModule } from '@/desktop/page-modules';
import { useDesktopPreferences } from '@/desktop/preferences';
import { binRows } from '@/modules/themes/shell/icon-actions';
import { useTemplateActions } from '@/modules/widgets/template-actions';
import { binSections } from './bin-sections';

/** The Recycle Bin of a theme with icons on its desktop. Every other look has none. */
export default function BinPage() {
  return usePageFrame() ? <BinWindow /> : <Navigate to="/dashboard" replace />;
}

function BinWindow() {
  const arrangement = usePageArrangement('bin');
  const modules = binSections.map(({ id, label }): PageModule => ({ id, label, headed: true, available: true, render: () => <Removed /> }));
  return arrangement ? <arrangement.View modules={modules} /> : <Removed />;
}

function Removed() {
  const installed = useQuery(getInstalledAppsOptions()).data?.installed;
  const links = useQuery(getLinksOptions()).data?.links;
  const { press } = useTemplateActions();
  const rows = binRows(useDesktopPreferences().preferences.workspace.desktopIcons, installed, links);
  if (!rows.length) return <p part="empty">The Recycle Bin is empty.</p>;
  return (
    <ul part="list">
      {rows.map(({ id, title }) => (
        <li key={String(id)} part="list.item">
          <span part="list.item.label">{String(title)}</span>
          <Button size="sm" onClick={() => press({ action: 'restore-icon', target: String(id) })?.()}>
            Restore
          </Button>
        </li>
      ))}
    </ul>
  );
}
