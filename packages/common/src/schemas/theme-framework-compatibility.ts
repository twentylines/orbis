import type { ThemeFrameworkDocument } from './theme-framework-contract.js';
import { themeFrameworkRuntimeAvailable } from './theme-framework-registry.js';
import { validateThemeFrameworkDocument } from './theme-framework-validation.js';
import { orbisVersionOrder, parseOrbisVersion } from './orbis-release-channel.js';

export function evaluateThemeFrameworkCompatibility(document: ThemeFrameworkDocument, host: { api: number; release: string }) {
  if (!validateThemeFrameworkDocument(document).valid) throw new TypeError('Invalid Daymoon Engine theme document.');
  const reasons: Array<'host-api' | 'host-release'> = [];
  if (host.api !== document.requires.api) reasons.push('host-api');
  if (!parseOrbisVersion(host.release) || !document.requires.releases.some((release) => orbisVersionOrder(release, host.release) === 0))
    reasons.push('host-release');
  return { hostRequirementsMet: reasons.length === 0, runtimeAvailable: themeFrameworkRuntimeAvailable, reasons };
}
