/** The parts of the Apps page, which a theme can place one by one. */
export const appsSections = [
  { id: 'library', label: 'Apps and links' },
  { id: 'docker', label: 'Other Docker apps' },
  { id: 'paired', label: 'Apps on paired servers' },
] as const;
export const appsSection = (search: string) => appsSections.find(({ id }) => id === new URLSearchParams(search).get('section'))?.id ?? null;
