import { useCallback } from 'react';
import toast from 'react-hot-toast';
import { useTranslation } from 'react-i18next';
import type { TranslatableError } from '@/types/error.types';

export const useErrorToast = () => {
  const { t } = useTranslation();
  return useCallback((error: TranslatableError) => void toast.error(t(error.message, error.intlParams)), [t]);
};
