import { IconActivity, IconAlertTriangle, IconCheck, IconHistory } from '@tabler/icons-react';

export const taskSections = [
  { id: 'running', label: 'Running', view: 'active', Icon: IconActivity },
  { id: 'attention', label: 'Needs attention', view: 'review', Icon: IconAlertTriangle },
  { id: 'recent', label: 'Recent activity', view: 'recent', Icon: IconCheck },
  { id: 'history', label: 'History', view: 'history', Icon: IconHistory },
] as const;
export type TaskSection = (typeof taskSections)[number]['id'];
