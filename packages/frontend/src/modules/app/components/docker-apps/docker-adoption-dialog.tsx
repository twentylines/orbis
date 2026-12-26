import { installationInvalidation } from '@/desktop/app-event-cache';
import { dashboardFetch } from '@/lib/dashboard-session-transport';
import { useId, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { DockerApp } from '@runtipi/common/schemas';
import { getAppOptions } from '@/api-client/@tanstack/react-query.gen';
import { Button } from '@/components/ui/Button';
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { PressedDialogContent } from '@/components/ui/Dialog/PressedDialogContent';
import { type FormValues, InstallForm } from '../install-form/install-form';

type PreparedApp = { urn: string; installId: string };
type Review = {
  reviewId: string;
  target: { urn: string; displayVersion: string };
  services: { source: string; target: string; image: string; restartPolicy: string }[];
  storage: { service: string; containerPath: string; sourceType: string; sourceName: string; targetPath: string }[];
  recovered: boolean;
  dataCopy: string;
  downtime: string;
  rollback: string;
};

const urnPattern = /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}:[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}$/;
const lookupKey = (id: string) => `orbis-docker-adoption:${id}`;
function loadTarget(id: string): PreparedApp | null {
  try {
    const state = JSON.parse(sessionStorage.getItem(lookupKey(id)) ?? 'null') as PreparedApp | null;
    return state && urnPattern.test(state.urn) && typeof state.installId === 'string' ? state : null;
  } catch {
    return null;
  }
}

async function adoptionRequest<T>(id: string, action: 'status' | 'prepare' | 'review' | 'apply' | 'cancel', input?: object): Promise<T> {
  const response = await dashboardFetch(`/api/docker-apps/${id}/adoption/${action}`, {
    method: input ? 'POST' : 'GET',
    credentials: 'include',
    cache: 'no-store',
    headers: input ? { 'Content-Type': 'application/json' } : undefined,
    body: input ? JSON.stringify(input) : undefined,
  });
  if (!response.ok) {
    const error = await response.json().catch(() => null);
    throw new Error(typeof error?.message === 'string' ? error.message : 'Docker adoption could not be verified.');
  }
  return response.json();
}

export function DockerAdoptionDialog({ app, onClose }: { app: DockerApp; onClose: () => void }) {
  const queryClient = useQueryClient();
  const formId = useId();
  const catalogueId = useId();
  const [localTarget, setTarget] = useState(() => loadTarget(app.id));
  const pending = useQuery({
    queryKey: ['docker-adoption-status', app.id],
    queryFn: () => adoptionRequest<{ target: PreparedApp | null }>(app.id, 'status'),
    staleTime: 0,
    refetchOnMount: 'always',
    retry: false,
    enabled: !localTarget,
  });
  const target = localTarget ?? pending.data?.target ?? null;
  const [input, setInput] = useState(localTarget?.urn ?? '');
  const [selected, setSelected] = useState('');
  const [plan, setPlan] = useState<Review | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [adopted, setAdopted] = useState(false);
  const catalogue = useQuery({
    ...getAppOptions({ path: { urn: selected } }),
    enabled: urnPattern.test(selected) && !target,
    retry: false,
  });
  const prepare = useMutation({
    meta: { invalidates: installationInvalidation(selected) },
    mutationFn: (values: FormValues) =>
      adoptionRequest<{ requestId: string }>(app.id, 'prepare', {
        appUrn: selected,
        form: { ...values, port: values.port ? Number(values.port) : undefined, localSubdomain: values.localSubdomain || undefined },
      }),
    onSuccess: ({ requestId }) => {
      const next = { urn: selected, installId: requestId };
      setTarget(next);
      try {
        sessionStorage.setItem(lookupKey(app.id), JSON.stringify(next));
      } catch {
        /* This dialog still retains the request. */
      }
    },
  });
  const review = useMutation({
    meta: { invalidates: false },
    mutationFn: (request: PreparedApp) => adoptionRequest<Review>(app.id, 'review', { appUrn: request.urn, installId: request.installId }),
    onSuccess: (next) => {
      setPlan(next);
      setConfirmed(false);
      apply.reset();
    },
  });
  const apply = useMutation({
    meta: { invalidates: target ? installationInvalidation(target.urn) : false },
    mutationFn: async () => {
      if (!target || !plan || !confirmed) throw new Error('Review the copy and confirm the original storage is stopped.');
      return adoptionRequest(app.id, 'apply', {
        appUrn: target.urn,
        installId: target.installId,
        reviewId: plan.reviewId,
        sourceWritersStopped: true,
      });
    },
    onSuccess: () => {
      setAdopted(true);
      try {
        sessionStorage.removeItem(lookupKey(app.id));
      } catch {
        /* The copy is already committed. */
      }
      queryClient.setQueryData(['docker-adoption-status', app.id], { target: null });
    },
  });
  const cancel = useMutation({
    meta: { invalidates: false },
    mutationFn: async () => {
      if (!target || !plan) throw new Error('Review the pending adoption before cancelling.');
      return adoptionRequest(app.id, 'cancel', { appUrn: target.urn, reviewId: plan.reviewId });
    },
    onSuccess: () => {
      setPlan(null);
      setConfirmed(false);
      apply.reset();
      queryClient.setQueryData(['docker-adoption-status', app.id], { target: null });
    },
  });
  const saving = prepare.isPending || review.isPending || apply.isPending || cancel.isPending;
  const busy = pending.isLoading || saving;
  const failure = apply.error ?? cancel.error ?? review.error ?? prepare.error ?? pending.error;
  const info = catalogue.data?.info;
  const mayPrepare = info && !catalogue.data?.app && !target;

  return (
    <Dialog open onOpenChange={(open) => !open && !saving && onClose()}>
      <PressedDialogContent size="md" className="docker-app-removal">
        <DialogHeader>
          <DialogTitle>
            Adopt <span className="docker-app-identifier">{app.name}</span>
          </DialogTitle>
        </DialogHeader>
        <div className="docker-app-removal-scroll">
          <div className="docker-app-review-body">
            {adopted ? (
              <output>
                The data copy was verified. Start the catalogue app from Installed apps and check its data before retiring the original Docker app.
              </output>
            ) : (
              <>
                <DialogDescription>
                  Prepare a stopped installation of the matching catalogue app. Orbis retains the original Docker deployment and copies its data into
                  the catalogue app.
                </DialogDescription>
                {target ? (
                  <p>
                    Prepared target <strong>{target.urn}</strong>. Wait for the install task to finish. Stop the original app, disable its Docker
                    restart policy, and stop any other writers to its data.
                  </p>
                ) : (
                  <>
                    <form
                      className="docker-adoption-lookup"
                      onSubmit={(event) => {
                        event.preventDefault();
                        if (urnPattern.test(input.trim())) setSelected(input.trim());
                      }}
                    >
                      <label htmlFor={catalogueId}>Catalogue app ID</label>
                      <input
                        id={catalogueId}
                        className="form-control"
                        value={input}
                        onChange={(event) => setInput(event.target.value)}
                        placeholder="app-id:store-id"
                        disabled={busy}
                      />
                      <Button type="submit" disabled={busy || !urnPattern.test(input.trim())}>
                        Load app
                      </Button>
                    </form>
                    {catalogue.isError ? <p role="alert">The selected catalogue app could not be loaded.</p> : null}
                    {catalogue.data?.app ? (
                      <p role="alert">The selected app is already installed. Adoption needs a new stopped catalogue installation.</p>
                    ) : null}
                    {mayPrepare ? (
                      <InstallForm
                        formId={formId}
                        info={info}
                        formFields={info.form_fields}
                        loading={busy}
                        onSubmit={(values) => prepare.mutate(values)}
                      />
                    ) : null}
                  </>
                )}
                {plan ? (
                  <>
                    <h3>Catalogue version {plan.target.displayVersion}</h3>
                    <p>{plan.dataCopy}</p>
                    <ul className="docker-app-review-list">
                      {plan.services.map((service) => (
                        <li key={service.target}>
                          <span className="docker-app-identifier">
                            {service.source} → {service.target}
                          </span>
                          <span className="docker-app-identifier">
                            {service.image} · restart {service.restartPolicy}
                          </span>
                        </li>
                      ))}
                    </ul>
                    <h3>Storage mappings</h3>
                    <ul className="docker-app-storage-list">
                      {plan.storage.map((mount) => (
                        <li key={mount.targetPath}>
                          <span className="docker-app-identifier">
                            {mount.sourceType} {mount.sourceName} → {mount.targetPath}
                          </span>
                          <span className="docker-app-identifier">
                            {mount.service} · {mount.containerPath}
                          </span>
                        </li>
                      ))}
                    </ul>
                    <p>{plan.downtime}</p>
                    <p>Verify a restorable backup and record the original restart policies before copying data.</p>
                    <p>{plan.rollback}</p>
                    <label className="docker-adoption-confirmation">
                      <input type="checkbox" checked={confirmed} disabled={busy} onChange={(event) => setConfirmed(event.target.checked)} />
                      <span>The original deployment and all writers to its storage are stopped.</span>
                    </label>
                  </>
                ) : null}
                {failure ? (
                  <p part="notice" data-level="error" className="workspace-message is-error" role="alert">
                    {failure.message}
                  </p>
                ) : null}
              </>
            )}
          </div>
        </div>
        <DialogFooter>
          <Button onClick={onClose} disabled={saving}>
            {adopted ? 'Done' : 'Close'}
          </Button>
          {!adopted && mayPrepare ? (
            <Button type="submit" form={formId} disabled={busy}>
              Prepare stopped app
            </Button>
          ) : null}
          {!adopted && target && !plan ? (
            <Button onClick={() => review.mutate(target)} disabled={busy}>
              Review adoption
            </Button>
          ) : null}
          {!adopted && plan ? (
            <Button onClick={() => apply.mutate()} disabled={busy || !confirmed}>
              {apply.isPending ? 'Copying…' : 'Copy data'}
            </Button>
          ) : null}
          {!adopted && plan && (plan.recovered || apply.isError) ? (
            <Button onClick={() => cancel.mutate()} disabled={busy}>
              Cancel pending copy
            </Button>
          ) : null}
        </DialogFooter>
      </PressedDialogContent>
    </Dialog>
  );
}
