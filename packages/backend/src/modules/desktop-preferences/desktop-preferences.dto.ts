import { homeGridSchema, toolbarOrderSchema, workspaceLayoutSchema } from '@runtipi/common/schemas/workspace-layout';
import { type } from 'arktype';
import { createArkDto } from 'nestjs-arktype';
import { appLaunchSchema, desktopAppearanceSchema, desktopWindowsSchema } from '@runtipi/common/schemas';
import { ownColoursSchema } from './own-colours.schema';
import { desktopColourPresetSchema, desktopWallpaperPresetSchema } from '@runtipi/common/schemas/desktop-appearance';

const widgetId = type.enumerated('applications', 'activity', 'storage', 'attention');
const widgetList = widgetId.array().narrow((items) => items.length <= 4 && new Set(items).size === items.length);
const iconId = /^(?:app|link|page):.{1,200}$/;
const iconRecord = (value: Record<string, unknown>) => Object.keys(value).length <= 1024 && Object.keys(value).every((id) => iconId.test(id));
const cell = type('1 <= number.integer <= 999');
export const desktopIconsSchema = type({
  since: 'number >= 0',
  'places?': type({ '[string]': type([cell, cell]) }).narrow(iconRecord),
  'removed?': type({ '[string]': type({ at: 'number >= 0', 'made?': 'number >= 0', 'gone?': 'true' }).onUndeclaredKey('delete') }).narrow(iconRecord),
  'added?': type('string <= 210')
    .array()
    .narrow((items) => items.length <= 1024 && items.every((id) => iconId.test(id))),
}).onUndeclaredKey('delete');
const workspace = type({
  'layout?': workspaceLayoutSchema,
  'grid?': homeGridSchema,
  order: widgetList,
  hidden: widgetList,
  wide: widgetList,
  'showAllApps?': 'boolean',
  'desktopIcons?': desktopIconsSchema,
  'pinnedApps?': type('string > 2 & string <= 180')
    .array()
    .narrow((items) => items.length <= 512 && new Set(items).size === items.length && items.every((item) => /^[^:]+:[^:]+$/.test(item))),
})
  .onUndeclaredKey('delete')
  .narrow(({ order }) => order.length === 4);

export const desktopPreferencesSchema = type({
  serverName: 'string > 0 & string <= 40',
  preset: desktopColourPresetSchema,
  'mode?': type.enumerated('light', 'dark', 'system'),
  density: type.enumerated('comfortable', 'compact'),
  'wallpaper?': type.enumerated('sandstone', 'tidal', 'canopy'),
  'wallpaperMode?': type.enumerated('theme', 'custom'),
  'wallpaperPreset?': desktopWallpaperPresetSchema,
  'workspace?': workspace,
  'toolbarOrder?': toolbarOrderSchema,
  'windows?': desktopWindowsSchema,
  'appLaunch?': appLaunchSchema,
  'showLogicalProcessors?': 'boolean',
  'powerControl?': type.enumerated('orbis', 'server'),
  'showStoreRecommendations?': 'boolean',
  'hiddenStoreRecommendationCategories?': type
    .enumerated('media', 'gaming', 'ai', 'finance', 'development', 'automation', 'utilities')
    .array()
    .atMostLength(7)
    .narrow((categories) => new Set(categories).size === categories.length),
  'appearance?': desktopAppearanceSchema,
  'colours?': ownColoursSchema,
}).onUndeclaredKey('delete');

export class DesktopPreferencesDto extends createArkDto(desktopPreferencesSchema, { name: 'DesktopPreferencesDto', input: true }) {}
