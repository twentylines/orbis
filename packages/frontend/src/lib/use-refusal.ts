import { useTranslation } from 'react-i18next';

/** Turns a refused request into the words Core gave for it. */
export function useRefusal() {
  const { t } = useTranslation();
  return async (response: Response) => {
    const body = (await response.json().catch(() => null)) as { message?: string; intlParams?: Record<string, string> } | null;
    return new Error(body?.message ? t(body.message, body.intlParams ?? {}) : 'Orbis did not answer. Try again.');
  };
}
