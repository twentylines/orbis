/** The parts of the page of one app, which a theme can place one by one, and the tab of Orbis each one is. */
export const appSections = [
  { id: 'notices', label: 'Notices', tab: null, always: true },
  { id: 'actions', label: 'Actions', tab: null, always: true },
  { id: 'about', label: 'Description', tab: 'meta', always: true },
  { id: 'details', label: 'Details', tab: 'info', always: true },
  { id: 'resources', label: 'Resources', tab: 'resources', always: false },
  { id: 'operations', label: 'Operations', tab: 'operations', always: true },
  { id: 'backups', label: 'Backups', tab: 'backups', always: false },
  { id: 'logs', label: 'Logs', tab: 'logs', always: false },
  { id: 'files', label: 'Files', tab: 'user-config', always: false },
] as const;
