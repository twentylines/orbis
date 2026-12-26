import type { CheckedFolder, Files } from '@runtipi/common/schemas/theme/check';
import { engineNeeded } from '@runtipi/common/schemas/theme/manifest';
import { themeOf } from './theme-check';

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
  const { id, name, version, api, author, licence, description, website, repository, changes, icon, icons } = manifest;
  const { category, keywords, sounds, phone, schemes, screenshots } = manifest;
  return {
    id,
    name,
    version,
    api,
    changes,
    icon,
    screenshots,
    about: written({
      publisher: author,
      licence,
      description,
      about: readmeOf(files),
      category,
      keywords,
      website,
      source: repository,
    }),
    engine: engineNeeded(manifest),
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
