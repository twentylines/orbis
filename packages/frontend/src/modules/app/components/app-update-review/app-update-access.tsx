import { useTranslation } from 'react-i18next';
import type { GetComposeDiffDto } from '@/api-client';

export function AppUpdateAccess({ access }: { access: GetComposeDiffDto['accessReview'] }) {
  const { t } = useTranslation();
  if (!access) return null;
  return (
    <span className="d-block text-break">
      {t('APP_UPDATE_NEW_ACCESS', { version: access.version, defaultValue: 'New access for version {{version}}' })}
      {access.items?.map((item) => (
        <span className="d-block" key={item}>
          {item}
        </span>
      ))}
    </span>
  );
}
