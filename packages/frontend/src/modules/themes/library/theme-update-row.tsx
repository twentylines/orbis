import { IconPalette } from '@tabler/icons-react';
import { motion, useIsPresent } from 'framer-motion';
import { Link } from 'react-router';
import { useReducedMotion } from '@/desktop/motion-preferences';
import { UpdateDownloadButton } from '@/modules/updates/pages/update-download-button';
import { useInstalledThemes, useShownTheme, useThemeChanges, type InstalledTheme } from './themes-api';

export const useThemeUpdates = () => {
  const { data } = useInstalledThemes();
  return data?.manage ? data.themes.filter(({ update, withdrawn }) => update && !withdrawn) : [];
};

/** A newer version of a theme, between the updates of the apps. */
export function ThemeUpdateRow({ theme }: { theme: InstalledTheme }) {
  const reduced = useReducedMotion();
  const present = useIsPresent();
  const shown = useShownTheme();
  const { busy, problem, update } = useThemeChanges();
  const { id, name, version, screenshots } = theme;
  return (
    <motion.li
      part="list.item"
      {...(busy ? { 'data-status': 'busy' } : undefined)}
      className="desktop-update-app"
      inert={!present}
      exit={{ opacity: 0, height: 0, paddingBlock: 0, minHeight: 0 }}
      transition={{ duration: reduced ? 0 : 0.25 }}
    >
      <Link className="desktop-update-app-info" to={`/app-store?view=themes&theme=${encodeURIComponent(id)}`}>
        <span part="list.item.icon" className="desktop-update-theme" aria-hidden="true">
          {screenshots[0] ? <img src={screenshots[0]} alt="" /> : <IconPalette size={22} />}
        </span>
        <span>
          <strong part="list.item.label">{name}</strong>
          <small part="list.item.detail">
            Theme, version {version} to {theme.update?.version}
          </small>
          {busy ? (
            <output part="status" data-status="busy" className="desktop-update-app-progress">
              Updating
            </output>
          ) : problem ? (
            <span role="alert" className="desktop-update-app-progress">
              {problem.message}
            </span>
          ) : null}
        </span>
      </Link>
      <UpdateDownloadButton
        busy={busy !== null}
        available={present}
        aria-label={busy ? `${name}: Updating` : `Update ${name}`}
        aria-disabled={busy !== null || undefined}
        onClick={() => void update(theme, shown?.id === id)}
      />
    </motion.li>
  );
}
