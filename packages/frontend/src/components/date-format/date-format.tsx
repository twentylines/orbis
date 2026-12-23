import { useAppContext } from '@/context/app-context';
import i18next from 'i18next';

type IProps = {
  date: Date | string;
};

export const DateFormat = ({ date }: IProps) => {
  const { userSettings } = useAppContext();
  const { timeZone } = userSettings;

  const locale = i18next.language;

  const formattedDate = new Date(date).toLocaleString(locale, { timeZone });

  return <>{formattedDate}</>;
};
