/** The parts of Home, which a theme can place one by one, and the cards they are in the layout of Orbis. */
export const homeSections = [
  { id: 'applications', label: 'Applications', card: 'applications' },
  { id: 'status', label: 'System status', card: 'activity' },
  { id: 'operations', label: 'Recent operations', card: 'storage' },
  { id: 'attention', label: 'Needs attention', card: 'attention' },
  { id: 'widgets', label: 'Widgets', card: null },
] as const;
