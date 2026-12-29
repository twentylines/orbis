import { getAllAppStoresOptions } from '@/api-client/@tanstack/react-query.gen';
import { RefreshAppStoresButton } from '@/components/refresh-app-stores/refresh-app-stores';
import { Button } from '@/components/ui/Button';
import { useAppContext } from '@/context/app-context';
import { useSuspenseQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';
import { AddAppStoreDialog } from '../components/add-app-store-dialog/add-app-store-dialog';
import { AppStoresTable } from '../components/app-stores-table/app-stores-table';
import { SettingCard, SettingRow } from '../components/setting-rows/setting-rows';
import { AutomaticAppUpdateSwitch } from './app-update-policy';

export const AppStoresContainer = () => {
  const { t } = useTranslation();
  const { user } = useAppContext();
  const { data } = useSuspenseQuery({ ...getAllAppStoresOptions() });
  return (
    <div className="setting-cards">
      <SettingCard
        id="setting-store-sources"
        title={t('SETTINGS_APPSTORES_TITLE')}
        action={
          <div className="setting-card-actions">
            <RefreshAppStoresButton short />
            <AddAppStoreDialog />
          </div>
        }
      >
        <AppStoresTable appStores={data.appStores} />
        <p className="setting-quiet">{t('SETTINGS_APPSTORES_WARNING')}</p>
      </SettingCard>
      {user.operator === true ? (
        <SettingCard title="App updates">
          <AutomaticAppUpdateSwitch />
          <SettingRow label="Time and backups">
            <Button asChild variant="outline">
              <Link to="/settings?tab=updates&setting=store-app-updates">Open</Link>
            </Button>
          </SettingRow>
        </SettingCard>
      ) : null}
    </div>
  );
};
