export const updateSections = [
  { id: 'orbis', label: 'Orbis' },
  { id: 'release', label: 'Release notes' },
  { id: 'system', label: 'Operating system' },
  { id: 'apps', label: 'Applications' },
  { id: 'sentinel', label: 'Sentinel' },
] as const;
export type UpdateSection = (typeof updateSections)[number]['id'];
