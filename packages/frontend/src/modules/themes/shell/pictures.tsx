import type { Icon } from '@runtipi/common/schemas/theme/manifest';
import { createContext, useContext, type ReactNode } from 'react';
import { own } from '@/modules/widgets/template-view';
import { pageDetails, pageIds } from '../workspace/page-registry';

export type Icons = Record<string, Icon>;
type Asset = (path: string) => string | undefined;

/** Bars and title bars take the small drawing of an icon, everything else the large one. */
const SmallContext = createContext(false);
export const SmallPictures = ({ children }: { children: ReactNode }) => <SmallContext value={true}>{children}</SmallContext>;

function Named({ name, alt, classes, icons, asset }: { name: string; alt: string; classes: string[]; icons: Icons; asset: Asset }) {
  const small = useContext(SmallContext);
  const [page = ''] = name.split('.', 1);
  const icon = icons[name] ?? icons[`page.${page}`];
  const address = icon && asset(small ? icon.small : icon.large);
  if (address) return <img src={address} alt={alt} {...own(classes)} draggable={false} />;
  const Drawn = pageDetails(pageIds.find((id) => id === page || name === `page.${id}`) ?? 'apps')?.Icon;
  return Drawn ? <Drawn {...own(classes)} stroke={1.75} {...(alt ? { role: 'img', 'aria-label': alt } : { 'aria-hidden': true })} /> : null;
}

const isNamed = (name: string) => name.startsWith('page.') || pageIds.some((page) => name.startsWith(`${page}.`));
/** Icons of pages and their categories: the ones of the theme, or those of Orbis. Apps keep their own logo. */
export const createPictures = (icons: Icons, asset: Asset) => (name: string, alt: string, classes: string[]) =>
  isNamed(name) ? <Named name={name} alt={alt} classes={classes} icons={icons} asset={asset} /> : undefined;
