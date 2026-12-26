import { Link } from 'react-router';
import { OrbisLogo } from '@/components/orbis-logo/orbis-logo';
import { IconCertificate, IconLogin, IconMoon, IconSun } from '@tabler/icons-react';
import { useDesktopPreferences } from '@/desktop/preferences';
import { useTranslation } from 'react-i18next';
import { useDecided } from '@/modules/themes/active-look';

export const GuestHeader = () => {
  const { resolvedMode, update } = useDesktopPreferences();
  const { t } = useTranslation();
  const decided = useDecided();
  return (
    <header part="taskbar" className="desktop-system-bar desktop-guest-bar">
      <Link to="/dashboard" className="desktop-brand" aria-label="Orbis shared apps">
        <OrbisLogo />
        <span>Orbis</span>
      </Link>
      <div part="tray" className="desktop-system-actions">
        <a
          part="tray.item"
          className="desktop-icon-button"
          href="/api/system/certificate"
          target="_blank"
          rel="noreferrer"
          aria-label={t('GUEST_DASHBOARD_DOWNLOAD_CERTIFICATE_TOOLTIP')}
        >
          <IconCertificate part="tray.item.icon" size={20} aria-hidden="true" />
        </a>
        {decided.has('mode') ? null : (
          <button
            part="tray.item"
            className="desktop-icon-button"
            type="button"
            aria-label={`Switch to ${resolvedMode === 'dark' ? 'light' : 'dark'} mode`}
            onClick={() => update({ mode: resolvedMode === 'dark' ? 'light' : 'dark' })}
          >
            {resolvedMode === 'dark' ? (
              <IconSun part="tray.item.icon" size={20} aria-hidden="true" />
            ) : (
              <IconMoon part="tray.item.icon" size={20} aria-hidden="true" />
            )}
          </button>
        )}
        <Link part="tray.item" to="/login" className="desktop-icon-button" aria-label={t('HEADER_LOGIN')}>
          <IconLogin part="tray.item.icon" size={20} aria-hidden="true" />
        </Link>
      </div>
    </header>
  );
};
