import { iconForCategory } from '@/modules/app/helpers/table-helpers';
import type { AppCategory } from '@/types/app.types';

export type StoreSection = 'apps' | 'themes' | AppCategory;
export const storeCategory = (value: string | null | undefined) => iconForCategory.find(({ id }) => id === value)?.id;
const categoryLabel = (id: AppCategory) => (id === 'ai' ? 'AI' : `${id.charAt(0).toUpperCase()}${id.slice(1)}`);

export const storeSections: readonly { id: StoreSection; label: string }[] = [
  { id: 'apps', label: 'Apps' },
  { id: 'themes', label: 'Themes' },
  ...iconForCategory.map(({ id }) => ({ id, label: categoryLabel(id) })),
];

/** The part of the Store an address asks for. The look of Orbis never writes a category into it. */
export function storeSection(search: string): StoreSection | null {
  const params = new URLSearchParams(search);
  const view = params.get('view');
  if (view === 'themes') return 'themes';
  return storeCategory(params.get('category')) ?? (view === 'apps' || params.has('store') ? 'apps' : null);
}
