import { useLocation, useNavigate, useSearchParams } from 'react-router';
import { useLayoutEffect, useRef } from 'react';
import { useTasks } from '@/desktop/tasks';
import { useAppContext } from '@/context/app-context';
import { useRestoreRequests } from '@/modules/host-transfer/receiver-request-context';
import { useAppNames } from '@/desktop/task-centre-records';
import { useSystemTaskActivity } from '@/desktop/use-system-task-activity';
import { OrbisMotionConfig } from '@/desktop/motion-config';
import { DesktopTaskPanel } from '@/desktop/desktop-task-panel';
import './tasks.css';

export default function Tasks() {
  const { user } = useAppContext();
  const tasks = useTasks();
  const requests = useRestoreRequests();
  const [params, setParams] = useSearchParams();
  const requestedApp = params.get('app');
  const appScope = requestedApp && requestedApp.length <= 180 && /^[^:]+:[^:]+$/.test(requestedApp) ? requestedApp : null;
  const requestedTask = params.get('task');
  const { key } = useLocation();
  const navigate = useNavigate();
  const page = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = page.current;
    const heading = element?.querySelector<HTMLElement>('.task-centre-heading');
    const scope = appScope ? element?.querySelector<HTMLElement>('.task-scope') : null;
    if (!element || !heading) return;
    const measure = () => {
      const scopeSpace = scope ? scope.getBoundingClientRect().height + Number.parseFloat(getComputedStyle(scope).marginBlockEnd) : 0;
      element.style.setProperty('--task-centre-page-heading-space', `${heading.getBoundingClientRect().height + scopeSpace}px`);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(heading);
    if (scope) observer.observe(scope);
    return () => observer.disconnect();
  }, [appScope]);
  const systemActivity = useSystemTaskActivity(!appScope, 'page');
  const names = useAppNames();
  const records = (tasks.data?.tasks ?? []).filter((task) => !appScope || task.appUrn === appScope);
  return (
    <div className="task-centre-page" ref={page}>
      {appScope ? (
        <div part="notice" className="task-scope">
          <span part="notice.text">
            Application: <strong>{names.get(appScope) ?? appScope}</strong>
          </span>
          <button
            part="button"
            type="button"
            onClick={() =>
              setParams((previous) => {
                const next = new URLSearchParams(previous);
                next.delete('app');
                return next;
              })
            }
          >
            Show all applications
          </button>
        </div>
      ) : null}
      <OrbisMotionConfig>
        <DesktopTaskPanel
          visibilityOwner={String(user.id)}
          key={`${appScope ?? 'all'}:${requestedTask ? key : ''}`}
          initialTask={requestedTask && `app:${requestedTask}`}
          surface="page"
          initialSource={appScope ?? 'all'}
          section={params.get('section')}
          onSection={(section) => {
            const next = new URLSearchParams(params);
            if (section) next.set('section', section);
            else next.delete('section');
            next.delete('task');
            void navigate({ search: next.toString() });
          }}
          tasks={records}
          names={names}
          restoreRequests={appScope ? undefined : requests}
          systemActivity={appScope ? undefined : systemActivity}
          loading={tasks.isPending}
          failed={tasks.isError}
          storageUnavailable={tasks.data?.storage === 'unavailable'}
          pendingRequests={appScope ? 0 : (requests?.pendingCount ?? 0)}
          criticalUpdate={false}
          retry={() => tasks.refetch({ cancelRefetch: false })}
          close={() => undefined}
        />
      </OrbisMotionConfig>
    </div>
  );
}
