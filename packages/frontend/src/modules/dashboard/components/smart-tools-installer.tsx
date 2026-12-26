import { Link } from 'react-router';
import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { SmartToolsPlan } from '@runtipi/common/schemas/drive-health';
import { usePreparedReview } from '@/components/ui/Dialog/use-prepared-review';
import { hostRequest } from '@/desktop/core-update-api';
import type { CoreUpdateStatus } from '@/desktop/core-update-state';
import { Dialog, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@/components/ui/Dialog/Dialog';
import { PressedDialogContent } from '@/components/ui/Dialog/PressedDialogContent';
import { reviewSmartTools, smartToolsRequest, SmartToolsRequestError, type SmartToolsJob } from '@/desktop/smart-tools';

export function SmartToolsInstaller({
  serverId,
  drivePath,
  missing,
  visible,
}: {
  serverId?: string | null;
  drivePath: string;
  missing: boolean;
  visible: boolean;
}) {
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  const host = useQuery({
    queryKey: ['orbis-host-update-status'],
    queryFn: ({ signal }) => hostRequest<CoreUpdateStatus>('status', undefined, signal),
    enabled: visible && missing && !serverId,
    retry: false,
    staleTime: 30000,
  });
  const [plan, setPlan] = useState<SmartToolsPlan | null>(null);
  const [requested, setRequested] = useState<string | null>(null);
  const review = useMutation({
    meta: { invalidates: false },
    mutationFn: () => reviewSmartTools(serverId),
    networkMode: 'always',
    onSuccess: setPlan,
  });
  const status = useQuery({
    queryKey: ['smart-tools-job', serverId ?? 'local'],
    queryFn: () => smartToolsRequest<{ available: boolean; job: SmartToolsJob | null }>('status', {}, serverId),
    enabled: visible && (missing || requested !== null),
    retry: false,
    refetchInterval: (query) => (['queued', 'running'].includes(query.state.data?.job?.state ?? '') || requested ? 1500 : 30_000),
    refetchIntervalInBackground: false,
  });
  const job = status.data?.job;
  const installing = job?.kind === 'smart-tools' && ['queued', 'running'].includes(job.state);
  const blocked = job && !job.retryable && ['queued', 'running', 'failed', 'interrupted'].includes(job.state);
  const install = useMutation({
    meta: { invalidates: false },
    mutationFn: async () => {
      if (!plan || Date.now() >= plan.expiresAt * 1000) throw new Error('This installation review expired. Cancel and review it again.');
      setRequested(plan.planId);
      const accepted = await smartToolsRequest<{ jobId: string; state: string }>('apply', { planId: plan.planId }, serverId);
      if (accepted.jobId !== plan.planId || !['queued', 'running'].includes(accepted.state))
        throw new Error('Installation was not confirmed. Refresh task status.');
      return accepted;
    },
    onSuccess: () => {
      setOpen(false);
      void status.refetch();
      void client.invalidateQueries({ queryKey: ['orbis-host-package-job'] });
    },
    onError: (error) => {
      if (error instanceof SmartToolsRequestError && error.rejected) setRequested(null);
      void status.refetch();
    },
  });
  useEffect(() => {
    if (job?.kind !== 'smart-tools' || !['complete', 'failed', 'interrupted'].includes(job.state)) return;
    if (requested === job.id) setRequested(null);
    if (job.state === 'complete' && missing) {
      setOpen(false);
      void client.invalidateQueries({ queryKey: ['drive-health', drivePath] });
    }
  }, [job?.id, job?.kind, job?.state, requested, client, drivePath, missing]);
  const refreshRequest = async () => {
    const current = await status.refetch();
    if (current.isSuccess && current.data.available && current.data.job?.id !== requested) {
      setRequested(null);
      setPlan(null);
    }
  };
  const waiting = review.isPending || install.isPending;
  const prepared = usePreparedReview(open, review.isError || Boolean(plan), opener, () => setOpen(false));
  if (missing && !serverId && host.data?.capabilities?.includes('packages.external.v1')) {
    return (
      <p part="notice" className="drive-health-tool-status">
        Drive health setup isn’t supported on this operating system yet.
      </p>
    );
  }
  return (
    <div className="drive-health-smart-tools">
      {missing ? (
        <>
          <p>
            smartmontools reads the health information built into physical drives. Orbis checks the official distribution package before installation.
          </p>
          <div className="drive-health-actions">
            <button
              part="button"
              ref={opener}
              className="btn btn-primary"
              type="button"
              disabled={Boolean(blocked) || requested !== null || review.isPending}
              onClick={() => {
                setPlan(null);
                install.reset();
                setOpen(true);
                review.mutate();
              }}
            >
              {installing ? 'Installing smartmontools…' : 'Install smartmontools'}
            </button>
          </div>
        </>
      ) : null}
      {installing ? (
        <output part="status" data-status="busy" className="drive-health-tool-status">
          Installing smartmontools. Drive health will refresh when installation finishes.
        </output>
      ) : null}
      {job?.kind === 'smart-tools' && ['failed', 'interrupted'].includes(job.state) ? (
        <p part="notice" data-level="warning" role="alert" className="drive-health-tool-status" data-tone="warning">
          Drive tools weren’t installed.{' '}
          {serverId ? (
            'Check Updates on the selected server.'
          ) : (
            <Link part="link" to="/updates">
              Review system updates
            </Link>
          )}
        </p>
      ) : null}
      {blocked && !installing && job?.kind !== 'smart-tools' ? (
        <p part="notice" data-level="warning" className="drive-health-tool-status" data-tone="warning">
          Drive tools will be available to install when system updates finish.
        </p>
      ) : null}
      {requested && !installing ? (
        <div className="drive-health-tool-status drive-health-tool-request">
          <output>Checking the installation request.</output>
          {open ? null : (
            <button part="button" className="btn" type="button" disabled={waiting || status.isFetching} onClick={() => void refreshRequest()}>
              Refresh status
            </button>
          )}
        </div>
      ) : null}
      <Dialog
        open={prepared}
        onOpenChange={(value) => {
          if (!waiting) setOpen(value);
        }}
      >
        <PressedDialogContent kind="question" size="sm" closeDisabled={waiting} className="drive-health-confirmation-dialog">
          <DialogHeader>
            <DialogTitle>Install SMART tools?</DialogTitle>
          </DialogHeader>
          <DialogDescription className="drive-health-tool-review">
            <p>Install smartmontools and its required dependencies from the trusted distribution repositories.</p>
            {plan ? (
              <ul part="list">
                {plan.selected.map((item) => (
                  <li part="list.item" key={item.name}>
                    {item.name} · {item.candidateVersion}
                  </li>
                ))}
              </ul>
            ) : null}
            {review.isError ? (
              <p part="notice" data-level="warning" role="alert" className="drive-health-tool-status" data-tone="warning">
                Orbis couldn’t prepare the installation. Review again to retry.
              </p>
            ) : null}
            {install.isError ? (
              <p part="notice" data-level="warning" role="alert" className="drive-health-tool-status" data-tone="warning">
                {requested ? 'Checking whether installation started…' : 'The installation didn’t start. Review again to retry.'}
              </p>
            ) : null}
            {status.isError && requested ? (
              <p part="notice" data-level="warning" role="alert" className="drive-health-tool-status" data-tone="warning">
                Task status is unavailable. The installation may still be running.
              </p>
            ) : null}
          </DialogDescription>
          <DialogFooter>
            <button data-cancel part="button" className="btn" type="button" disabled={waiting} onClick={() => setOpen(false)}>
              Cancel
            </button>
            {requested ? (
              <button
                part="button"
                className="btn btn-primary"
                type="button"
                disabled={waiting || status.isFetching}
                onClick={() => void refreshRequest()}
              >
                Refresh status
              </button>
            ) : (review.isError || install.isError || !plan) && !waiting ? (
              <button
                part="button"
                className="btn btn-primary"
                type="button"
                disabled={Boolean(blocked)}
                onClick={() => {
                  setPlan(null);
                  install.reset();
                  review.mutate();
                }}
              >
                Review again
              </button>
            ) : (
              <button
                part="button"
                className="btn btn-primary"
                type="button"
                disabled={waiting || !plan || Boolean(blocked)}
                onClick={() => install.mutate()}
              >
                {install.isPending ? 'Starting installation…' : 'Install'}
              </button>
            )}
          </DialogFooter>
        </PressedDialogContent>
      </Dialog>
    </div>
  );
}
