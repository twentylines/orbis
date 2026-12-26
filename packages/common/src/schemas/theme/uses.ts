import {
  actions,
  blockAttributes,
  data,
  deskSizes,
  iconNames,
  iconOrders,
  lists,
  modules,
  ownLimits,
  pages,
  parts,
  presentation,
  renamed,
  shellValues,
  slots,
  sounds,
  states,
  templateNames,
  tokens,
  widgetIcons,
  widgetSizes,
  widgetTints,
  windowBars,
  windowFlights,
  windowSides,
} from './registry.js';

/** The names in "uses" of theme.json: true when this engine has reached the version they stand under. What is false may be left out, and nothing else. */
export type Uses = ReadonlyMap<string, boolean>;

let names: Set<string> | undefined;
/** Whether any piece of the contract has this name, whatever it is. */
export function isPublicName(name: string, api: number): boolean {
  names ??= new Set<string>([
    ...[
      parts,
      states,
      modules,
      data,
      lists,
      actions,
      slots,
      tokens,
      shellValues,
      sounds,
      presentation,
      ownLimits,
      windowFlights,
      windowSides,
    ].flatMap((group) => Object.keys(group)),
    ...[pages, templateNames, iconNames, widgetIcons, widgetTints, widgetSizes, deskSizes, iconOrders, windowBars, blockAttributes].flat(),
    ...Object.values(lists).flatMap(({ fields }) => Object.keys(fields)),
    ...Object.values(presentation).flatMap(({ values }) => [...values]),
    ...Object.values(data).flatMap((value) => ('values' in value ? [...value.values] : [])),
  ]);
  return names.has(name) || renamed.some((entry) => entry.from === name && entry.api > api);
}
