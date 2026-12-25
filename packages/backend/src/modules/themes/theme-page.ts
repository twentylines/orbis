import type { CheckedFolder, Files } from '@runtipi/common/schemas/theme/check';
import { themeOf } from './theme-check';

/** Fields that a theme.json may hold once the contract knows them. Until then the checker leaves them out. */
type Coming = { icon?: string; about?: string; category?: string; keywords?: string[]; source?: string; engine?: string };

const readmeOf = (files: Files) => {
  const [, contents] = [...files].find(([name]) => /^README(?:\.(?:md|txt))?$/i.test(name)) ?? [];
  return contents && Buffer.from(contents).toString().trim().slice(0, 8000);
};
const written = <Value extends object>(value: Value) =>
  Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined && entry !== '')) as {
    [Name in keyof Value]: Exclude<Value[Name], undefined>;
  };

/** What a store says about a theme. All of it comes from the files, so the page and the package never disagree. */
export function pageOf(files: Files, checked: CheckedFolder) {
  const manifest = themeOf(checked);
  if (!manifest) throw new Error('Only a theme that passed the check has a page.');
  const more = manifest as Coming;
  const { id, name, version, api, author, licence, description, website, changes, icons, sounds, phone, schemes, screenshots } = manifest;
  return {
    id,
    name,
    version,
    api,
    changes,
    icon: more.icon,
    screenshots,
    about: written({
      publisher: author,
      licence,
      description,
      about: more.about ?? readmeOf(files),
      category: more.category,
      keywords: more.keywords,
      website,
      source: more.source,
    }),
    engine: more.engine,
    contents: {
      screens: Object.keys(checked.templates).sort(),
      icons: Object.keys(icons).length,
      sounds: Object.keys(sounds).length,
      fonts: checked.assets.filter((asset) => asset.endsWith('.woff2')).length,
      schemes: schemes.map((scheme) => scheme.name),
      phone: Object.keys(phone).length > 0,
    },
  };
}
