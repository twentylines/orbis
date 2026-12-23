export type Topic = 'app' | 'app-logs' | 'runtipi-logs';

type AppEventType =
  | 'status_change'
  | 'install_success'
  | 'install_error'
  | 'uninstall_success'
  | 'uninstall_error'
  | 'reset_success'
  | 'reset_error'
  | 'update_success'
  | 'update_error'
  | 'start_success'
  | 'start_error'
  | 'stop_success'
  | 'stop_error'
  | 'restart_success'
  | 'restart_error'
  | 'generate_env_success'
  | 'generate_env_error'
  | 'backup_success'
  | 'backup_error'
  | 'restore_success'
  | 'restore_error';

type AppStatusType =
  | 'running'
  | 'stopped'
  | 'starting'
  | 'stopping'
  | 'updating'
  | 'missing'
  | 'installing'
  | 'uninstalling'
  | 'resetting'
  | 'restarting'
  | 'backing_up'
  | 'restoring';

export type SSE =
  | { topic: 'app'; data: { event: AppEventType; appUrn: string; appStatus?: AppStatusType; error?: string } }
  | { topic: 'app-logs'; data: { event: 'newLogs' | 'stopLogs'; appUrn: string; lines?: string[] } }
  | { topic: 'runtipi-logs'; data: { event: 'newLogs' | 'stopLogs'; lines?: string[] } };
