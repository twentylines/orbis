import { useId } from 'react';
import { Link } from 'react-router';
import { useAppContext } from '@/context/app-context';
import { useDesktopPreferences } from '@/desktop/preferences';
import { useWindowVisible } from '@/desktop/window-visibility';
import { Button } from '@/components/ui/Button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/Select/Select';
import './theme-packs-catalogue.css';
import './theme-packs-store.css';
import { useFrameworkCatalogue } from './use-framework-catalogue';
import { FrameworkThemeStore } from './framework-theme-store';
import { frameworkStoreEntries } from './framework-packages';
import { useFrameworkPackages } from './use-framework-packages';
import { frameworkDefaultRequested } from './framework-shell-palette';

const chooseDefault = () => window.dispatchEvent(new Event(frameworkDefaultRequested));

export function ThemeSetting() {
  const applied = useDesktopPreferences().frameworkAppearanceMode === 'framework';
  const id = useId();
  return (
    <section className="appearance-section theme-selection-section" aria-labelledby={`${id}-heading`}>
      <div>
        <h2 id={`${id}-heading`}>Theme</h2>
      </div>
      <div className="theme-packs-settings">
        <Select value={applied ? 'framework-layout' : 'orbis'} onValueChange={(value) => value === 'orbis' && applied && chooseDefault()}>
          <SelectTrigger id={`${id}-select`} aria-label="Theme">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {applied ? (
              <SelectItem value="framework-layout" disabled>
                Framework layout
              </SelectItem>
            ) : null}
            <SelectItem value="orbis">Default</SelectItem>
          </SelectContent>
        </Select>
        <Button asChild className="theme-settings-store-link">
          <Link to="/app-store?view=themes">Browse themes</Link>
        </Button>
      </div>
    </section>
  );
}

export function ThemeStore({ search = '' }: { search?: string }) {
  const { user } = useAppContext();
  const applied = useDesktopPreferences().frameworkAppearanceMode === 'framework';
  const visible = useWindowVisible();
  const framework = useFrameworkCatalogue(user.operator && visible);
  const packages = useFrameworkPackages(user.id, user.operator && visible);
  const id = useId();
  const themes = user.operator ? frameworkStoreEntries(framework.data?.catalogue, packages.data, search) : [];
  const empty = !user.operator || (framework.data?.status === 'ready' && !framework.error && packages.data && !themes.length);
  return (
    <section className="theme-packs-section theme-packs-store" aria-labelledby={`${id}-heading`}>
      <h2 id={`${id}-heading`} className="visually-hidden">
        Themes
      </h2>
      <div className="theme-packs-content" aria-busy={packages.busy}>
        <div className="theme-packs-toolbar">
          <span>{applied ? 'A theme is applied.' : 'Using Default.'}</span>
          {user.operator ? (
            <Button
              id={`${id}-refresh`}
              type="button"
              disabled={packages.busy}
              onClick={() => {
                framework.refresh();
                packages.refresh();
              }}
            >
              Refresh
            </Button>
          ) : null}
          {applied ? (
            <Button type="button" disabled={packages.busy} onClick={chooseDefault}>
              Use Default
            </Button>
          ) : null}
        </div>
        {user.operator ? (
          <FrameworkThemeStore
            key={user.id}
            accountId={user.id}
            entries={themes}
            packages={packages}
            catalogue={framework.data}
            catalogueError={framework.error}
            busy={packages.busy}
            refreshId={`${id}-refresh`}
          />
        ) : null}
        {empty ? (
          <p className="theme-packs-empty">{search.trim() ? 'No themes match your search.' : 'No themes are available. Default is active.'}</p>
        ) : null}
        <Button asChild>
          <a href="https://github.com/twentylines/orbis-themes/blob/main/docs/README.md" target="_blank" rel="noopener noreferrer">
            Create your own
          </a>
        </Button>
      </div>
    </section>
  );
}
