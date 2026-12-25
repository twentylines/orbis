import { AppLogo } from '@/components/app-logo/app-logo';
import { Skeleton } from '@/components/ui/Skeleton/Skeleton';
import { Button } from '@/components/ui/Button';
import { WrapWords } from '@/components/wrap-words/wrap-words';
import { useWindowVisible } from '@/desktop/window-visibility';
import type { AppInfoSimple } from '@/types/app.types';
import { useId } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useLocation } from 'react-router';
import { useStorePreview } from '../../pages/store-preview-context';
import { storePreviewLinkProps } from '../../pages/store-preview-navigation';
import './store-tile.css';
import { storeLabel } from '../app-source/app-source';
import { catalogueInstallAllowed } from '../../helpers/catalogue-compatibility';

export function StoreTile({
  app,
  isLoading,
  catalogueRow = false,
  quickInstall = false,
  installed = false,
  pending = false,
  onInstall,
  onPrepareInstall,
}: {
  app: AppInfoSimple;
  isLoading: boolean;
  catalogueRow?: boolean;
  quickInstall?: boolean;
  installed?: boolean;
  pending?: boolean;
  onPrepareInstall?: (app: AppInfoSimple) => void;
  onInstall?: (app: AppInfoSimple, trigger: HTMLButtonElement) => void;
}) {
  const { t } = useTranslation();
  const location = useLocation();
  const preview = useStorePreview();
  const visible = useWindowVisible();
  const id = useId();
  const age = Date.now() - app.created_at;
  const isNew = app.created_at > 0 && age >= 0 && age < 14 * 24 * 60 * 60 * 1000;
  const open = preview?.selectedUrn;
  // The open page may show this app from another store. The tile must not offer to install a different one than that page.
  const otherSource = open !== app.urn && Boolean(app.sources?.some(({ urn }) => urn === open));
  const selected = open === app.urn || otherSource;
  const installable = catalogueInstallAllowed(app);
  const notice = installable ? '' : app.deprecated ? 'Deprecated' : app.compatibility?.supported === false ? 'Not supported yet' : 'Unavailable';
  const showInstall = quickInstall && Boolean(onInstall) && !installed && !pending && !isLoading && installable && !otherSource;

  return (
    <div className="orbis-store-product">
      <Link
        part="card app"
        data-app={app.urn}
        {...(pending ? { 'data-status': 'busy' } : undefined)}
        data-state={preview?.split && selected ? 'active' : undefined}
        ref={visible ? preview?.onCardMount : undefined}
        aria-labelledby={`${id}-name`}
        aria-describedby={`${id}-description${notice || app.store ? ` ${id}-notice` : ''}${installed || pending ? ` ${id}-state` : ''}`}
        className={`app-tile orbis-store-tile${catalogueRow ? ' orbis-store-tile-catalogue' : ''}`}
        {...storePreviewLinkProps(location, app.urn)}
        preventScrollReset
        data-store-app={visible ? app.urn : undefined}
        data-store-sources={visible ? app.sources?.map(({ urn }) => urn).join(' ') : undefined}
        aria-controls={preview?.split ? 'store-app-preview' : undefined}
        aria-expanded={preview?.split ? selected : undefined}
      >
        <div className="orbis-store-tile-art">
          {catalogueRow ? null : (
            <div className="orbis-store-tile-art-backdrop" aria-hidden="true">
              <img
                src={`/api/marketplace/apps/${encodeURIComponent(app.urn)}/image`}
                width={160}
                height={160}
                alt=""
                loading="lazy"
                decoding="async"
                draggable={false}
              />
            </div>
          )}
          <Skeleton loading={isLoading}>
            <AppLogo
              part="app.icon"
              className="orbis-store-logo"
              urn={app.urn}
              size={72}
              placeholder={isLoading}
              loading={catalogueRow ? 'eager' : undefined}
            />
          </Skeleton>
          <span className="orbis-store-tile-categories">
            {app.categories.map((category, index) => (
              <span key={category}>
                {index ? <span aria-hidden="true"> · </span> : null}
                {t(`APP_CATEGORY_${category.toUpperCase()}`)}
              </span>
            ))}
          </span>
        </div>
        <div className="orbis-store-tile-copy">
          <div className="orbis-store-tile-title">
            <h3 part="app.label" id={`${id}-name`}>
              <Skeleton loading={isLoading}>
                <WrapWords text={app.name} />
              </Skeleton>
            </h3>
          </div>
          <p id={`${id}-description`} part="app.detail" className="orbis-store-tile-description">
            <Skeleton loading={isLoading}>{app.short_desc}</Skeleton>
          </p>
          <div className="orbis-store-tile-footer">
            {notice || app.store ? (
              <span
                {...(notice ? { part: 'status', 'data-level': 'warning' } : { part: 'app.detail' })}
                id={`${id}-notice`}
                className="orbis-store-tile-notice"
              >
                {[storeLabel(app.store), notice].filter(Boolean).join(' · ')}
              </span>
            ) : isNew ? (
              <span part="status" className="orbis-store-tile-new">
                {t('APP_NEW')}
              </span>
            ) : (
              <span />
            )}
            {showInstall ? (
              <span className="orbis-store-install-slot" aria-hidden="true" />
            ) : (
              <span
                {...(installed || pending ? { part: 'status', 'data-status': pending ? 'busy' : undefined } : undefined)}
                id={installed || pending ? `${id}-state` : undefined}
                className="orbis-store-tile-action"
              >
                {installed ? 'Installed' : pending ? 'Pending' : 'Preview'}
              </span>
            )}
          </div>
        </div>
      </Link>
      {showInstall ? (
        <Button
          type="button"
          className="orbis-store-quick-install"
          aria-label={`Install ${app.name}`}
          aria-haspopup="dialog"
          onPointerEnter={() => onPrepareInstall?.(app)}
          onFocus={() => onPrepareInstall?.(app)}
          onPointerDown={() => onPrepareInstall?.(app)}
          onClick={(event) => onInstall?.(app, event.currentTarget)}
        >
          Install
        </Button>
      ) : null}
    </div>
  );
}
