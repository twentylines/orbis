const browsers: [name: string, sign: RegExp][] = [
  ['Edge', /\bEdg(?:e|A|iOS)?\//],
  ['Opera', /\bOPR\//],
  ['Samsung Internet', /\bSamsungBrowser\//],
  ['Firefox', /\b(?:Firefox|FxiOS)\//],
  ['Chrome', /\b(?:Chrome|CriOS)\//],
  ['Safari', /\bSafari\//],
];
const systems: [name: string, sign: RegExp][] = [
  ['iPhone', /\biPhone\b/],
  ['iPad', /\biPad\b/],
  ['Android', /\bAndroid\b/],
  ['Windows', /\bWindows\b/],
  ['macOS', /\bMac OS X\b/],
  ['ChromeOS', /\bCrOS\b/],
  ['Linux', /\bLinux\b/],
];
const found = (list: typeof browsers, agent: string) => list.find(([, sign]) => sign.test(agent))?.[0];

/** What a browser says about itself, in words. */
export function deviceName(agent: string | null) {
  const browser = found(browsers, agent ?? '');
  const system = found(systems, agent ?? '');
  return browser && system ? `${browser} on ${system}` : (browser ?? system ?? 'Unknown device');
}
export const isHandheld = (agent: string | null) => /\b(?:iPhone|iPad|Android)\b/.test(agent ?? '');
