import { modules, pages, type PageName } from '@runtipi/common/schemas/theme/registry';
import { checkTemplate } from '@runtipi/common/schemas/theme/template';
import { expect, test } from 'vitest';
import { pageCategories } from './workspace/page-registry';

const offered = (page: PageName) =>
  Object.entries(modules)
    .filter(([, module]) => module.page === page)
    .map(([name, { label }]) => ({ id: name.slice(page.length + 1), label }))
    .sort((left, right) => left.id.localeCompare(right.id));

test.each(pages.filter((page) => !['home', 'apps', 'store'].includes(page)))('a theme may name exactly the modules that %s has', (page) => {
  const shown = (pageCategories[page]?.list ?? []).map(({ id, label }) => ({ id, label }));
  expect(shown.length).toBeGreaterThan(0);
  expect(offered(page)).toEqual(shown.sort((left, right) => left.id.localeCompare(right.id)));
  for (const { id } of shown) expect(checkTemplate(`<module name="${page}.${id}"/>`, `page.${page}`).messages).toEqual([]);
});
