import { themeGuideText, type ThemeTopic } from '@runtipi/common/schemas/theme/guide';
import { referenceText } from '@runtipi/common/schemas/theme/reference';
import { assetTypes, limits } from '@runtipi/common/schemas/theme/registry';
import { maximumPackage } from './theme-files';
import { maximumDrafts } from './theme-drafts.service';

const megabytes = (bytes: number) => `${bytes / 1024 / 1024} MB`;

/** Facts only: what a theme is made of, what it may hold and how the check answers. */
export const themeGuide = () => ({
  reference: referenceText(),
  limits: {
    files: limits.files,
    everythingTogether: megabytes(maximumPackage),
    oneFile: megabytes(limits.fileBytes),
    oneTextFile: `${limits.textBytes / 1024} KB`,
    pictureSide: `${limits.imageSide} pixels`,
    drafts: maximumDrafts,
  },
  assets: `Files in assets can be ${Object.keys(assetTypes).join(', ')}. Tools only send text: an svg is sent like any other file, a person adds the rest by importing the theme as a file or folder.`,
  check: {
    form: { level: 'error or warning', file: 'path in the theme', line: 'from 1', column: 'from 1', message: 'what is wrong', fix: 'what to do' },
    meaning:
      'A theme with an error cannot be installed. Warnings are for names that are ignored and text that is hard to read. There are no numbered codes.',
  },
  publishing: {
    needed: ['id', 'name', 'version', 'author', 'licence'],
    shownOnItsPage: ['description', 'website', 'screenshots', 'changes', 'README.md'],
    rules: [
      'Every published version needs a higher version number than the one before.',
      'An id belongs to whoever published it first.',
      'Unused files stay private. Orbis removes notes from pictures, WAV and MP3 files. Ogg comments stay in the sound and need your approval.',
    ],
  },
});

/** What an AI reads: how a theme is built, then one topic at a time. Publishing comes with the topic that has the page in the store. */
export function themeGuideTopic(topic?: ThemeTopic) {
  const { limits, assets, publishing } = themeGuide();
  const text = themeGuideText(topic);
  if (!topic) return { text, limits, assets };
  return topic === 'extras' ? { text, publishing } : { text };
}
