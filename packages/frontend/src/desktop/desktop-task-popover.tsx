import { DesktopTaskPanel } from './desktop-task-panel';
import { OrbisMotionConfig } from './motion-config';
import { useAppNames } from './task-centre-records';
import { useSystemTaskActivity } from './use-system-task-activity';
import type { TaskRecord } from '@runtipi/common/schemas/task-history';
import type { useRestoreRequests } from '@/modules/host-transfer/receiver-request-context';
import '../components/ui/dropdown.css';
import './desktop-task-panel.css';

export function DesktopTaskPopoverContent({
  visibilityOwner,
  attentionUnavailable,
  retryAttention,
  tasks,
  restoreRequests,
  loading,
  failed,
  storageUnavailable,
  pendingRequests,
  criticalUpdate,
  retry,
  close,
}: {
  visibilityOwner: string;
  attentionUnavailable: boolean;
  retryAttention: () => void;
  tasks: TaskRecord[];
  restoreRequests: ReturnType<typeof useRestoreRequests>;
  loading: boolean;
  failed: boolean;
  storageUnavailable: boolean;
  pendingRequests: number;
  criticalUpdate: boolean;
  retry: () => void;
  close: () => void;
}) {
  const names = useAppNames(true);
  const systemActivity = useSystemTaskActivity(true);
  return (
    <OrbisMotionConfig>
      <DesktopTaskPanel
        visibilityOwner={visibilityOwner}
        attentionUnavailable={attentionUnavailable}
        retryAttention={retryAttention}
        tasks={tasks}
        names={names}
        restoreRequests={restoreRequests}
        systemActivity={systemActivity}
        loading={loading}
        failed={failed}
        storageUnavailable={storageUnavailable}
        pendingRequests={pendingRequests}
        criticalUpdate={criticalUpdate}
        retry={retry}
        close={close}
      />
    </OrbisMotionConfig>
  );
}
