import { useId, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { IconBuildingStore, IconServer, IconSwitchHorizontal } from '@tabler/icons-react';
import toast from 'react-hot-toast';
import { Trans } from 'react-i18next';
import { Alert, AlertDescription } from '@/components/ui/Alert/Alert';
import { getInstalledAppsQueryKey } from '@/api-client/@tanstack/react-query.gen';
import { useAppContext } from '@/context/app-context';
import type { AppInfo } from '@/types/app.types';
import { Button } from '@/components/ui/Button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { ScrollArea } from '@/components/ui/ScrollArea/ScrollArea';
import { InstallForm, type FormValues, type InstallSettings } from '@/modules/app/components/install-form/install-form';
import { InstallFormButtons } from '@/modules/app/components/install-form-buttons/install-form-buttons';
import { AppSourceSwitch, sourceChoices, storeLabel, type AppSourceEntry } from '@/modules/app/components/app-source/app-source';
import { clusterRequest, useCluster } from './cluster';
import { ServerSelector } from './cluster-rack';
import { useDesktopDisplay } from './preferences';
import './cluster-install.css';
import { catalogueInstallAllowed } from '@/modules/app/helpers/catalogue-compatibility';
import { useReviewedStore } from '@/modules/app/helpers/use-reviewed-store';

type InstallContext = {
  info: AppInfo;
  source: { appName: string; storeUrl: string; branch: string };
  /** Unknown to an older Orbis. */
  repository?: string;
  sources?: AppSourceEntry[];
  installed: boolean;
  /** Older servers do not tell it. */
  status?: string;
  settings: InstallSettings;
};
type AcceptedInstall = { accepted: true; urn: string; requestId: string; followed?: true; message?: string } | { accepted: false; message: string };

function whyNotAgain(status: string | undefined, server: string) {
  if (status === 'installing') return `This app is being installed on ${server} right now.`;
  if (status === 'uninstalling') return `This app is being removed from ${server}. You can install it again when that is done.`;
  return `This app is already installed on ${server}. Choose another server to install a separate copy.`;
}

export function ClusterInstallDialog({
  urn: listedUrn,
  sources = [],
  serverId,
  name,
  initialValues,
  isOpen,
  onClose,
}: {
  urn: string;
  sources?: AppSourceEntry[];
  serverId: string;
  name: string;
  initialValues?: Record<string, unknown>;
  isOpen: boolean;
  onClose: () => void;
}) {
  const cluster = useCluster();
  const { user } = useAppContext();
  const { preferences } = useDesktopDisplay();
  const queryClient = useQueryClient();
  // Every server has its own stores. The app is known on this one, and found through its store on any other.
  const [known, setKnown] = useState<{ serverId: string; urn: string; sources: AppSourceEntry[] }>({ serverId, urn: listedUrn, sources });
  const [choice, setChoice] = useState(serverId);
  const [selecting, setSelecting] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  const formId = useId();
  const target = cluster.data?.servers.find((server) => server.id === choice);
  const targetName = target?.local ? preferences.serverName : (target?.name ?? 'Server unavailable');
  const source = useQuery({
    queryKey: ['cluster-install-context', known.serverId, known.urn],
    queryFn: () =>
      clusterRequest<InstallContext>(`/servers/${encodeURIComponent(known.serverId)}/read/install-context?urn=${encodeURIComponent(known.urn)}`),
    enabled: isOpen,
    staleTime: 0,
    retry: false,
  });
  const mapped = useQuery({
    queryKey: ['cluster-install-target', choice, source.data?.source],
    queryFn: () => {
      const identity = source.data?.source;
      if (!identity) throw new Error('The app’s store could not be identified.');
      return clusterRequest<InstallContext>(`/servers/${encodeURIComponent(choice)}/read/install-context?${new URLSearchParams(identity)}`);
    },
    enabled: isOpen && choice !== known.serverId && !!source.data && !!target,
    staleTime: 0,
    retry: false,
  });
  const contextQuery = choice === known.serverId ? source : mapped;
  const context = target ? contextQuery.data : undefined;
  const urn = choice === known.serverId ? known.urn : context?.info.urn;
  const offered = context?.sources ?? (choice === known.serverId ? known.sources : []);
  const installedThere = context?.installed || offered.some((entry) => entry.installed);
  const choices = urn && !installedThere ? sourceChoices(offered, urn) : [];
  useReviewedStore(isOpen ? `${choice}:${urn}` : undefined, context && (context.repository ?? JSON.stringify(context.source)), onClose);
  const canInstall =
    user.operator &&
    cluster.data?.role !== 'member' &&
    !!target &&
    !!context &&
    !installedThere &&
    catalogueInstallAllowed(context.info) &&
    !contextQuery.isFetching &&
    !contextQuery.isError &&
    !source.isError;
  const install = useMutation({
    mutationFn: async (values: FormValues) => {
      if (!canInstall || !context) throw new Error('Choose an available server first.');
      const result = await clusterRequest<AcceptedInstall>(`/servers/${encodeURIComponent(choice)}/command`, 'POST', {
        action: 'install-app',
        payload: {
          name: context.info.name,
          urn: context.info.urn,
          ...(context.repository === undefined ? { source: context.source } : { repository: context.repository }),
          form: {
            ...values,
            port: values.port ? Number(values.port) : undefined,
            localSubdomain: values.localSubdomain || undefined,
            maxBackups: Number.isNaN(values.maxBackups) ? undefined : values.maxBackups,
          },
        },
      });
      if (!result.accepted) throw new Error(result.message);
      return result;
    },
    onSuccess: ({ followed, message }) => {
      if (message) toast(message);
      else toast.success(`Installation started on ${targetName}.${followed ? ' The Task centre shows its progress.' : ''}`);
      void queryClient.invalidateQueries({ queryKey: ['tasks'] });
      void queryClient.invalidateQueries({ queryKey: ['cluster-server', choice, 'apps'] });
      void queryClient.invalidateQueries({ queryKey: ['cluster-install-context'] });
      void queryClient.invalidateQueries({ queryKey: ['cluster-install-target'] });
      void queryClient.invalidateQueries({ queryKey: getInstalledAppsQueryKey() });
      onClose();
    },
  });
  const error = install.error ?? source.error ?? contextQuery.error;
  return (
    <>
      <Dialog
        open={isOpen}
        onOpenChange={(open) => {
          if (!open && !install.isPending && !selecting) onClose();
        }}
      >
        <DialogContent className="cluster-install-dialog">
          <DialogHeader>
            <DialogTitle>Install {context?.info.name ?? name}</DialogTitle>
          </DialogHeader>
          <ScrollArea maxheight={500}>
            <DialogDescription>
              <div className="cluster-install-target">
                <div>
                  <IconServer size={22} aria-hidden="true" />
                  <span>
                    <small>Install on</small>
                    <strong>{targetName}</strong>
                  </span>
                </div>
                {(cluster.data?.servers.length ?? 0) > 1 && cluster.data?.role !== 'member' ? (
                  <Button ref={opener} type="button" disabled={install.isPending} onClick={() => setSelecting(true)}>
                    <IconSwitchHorizontal size={18} aria-hidden="true" /> Change server
                  </Button>
                ) : null}
              </div>
              {urn && choices.length ? (
                <div className="cluster-install-target">
                  <div>
                    <IconBuildingStore size={22} aria-hidden="true" />
                    <span>
                      <small>From the store</small>
                      <strong>{storeLabel(choices.find((source) => source.urn === urn)?.store)}</strong>
                    </span>
                  </div>
                  <AppSourceSwitch
                    sources={choices}
                    urn={urn}
                    disabled={install.isPending}
                    onChoose={(next) => {
                      setKnown({ serverId: choice, urn: next, sources: offered });
                      install.reset();
                    }}
                  />
                </div>
              ) : null}
              {context && !installedThere && user.operator && context.info.force_pull ? (
                <Alert variant="warning">
                  <AlertDescription>
                    <Trans i18nKey="APP_INSTALL_FORM_FORCE_PULL_WARNING" values={{ tag: context.info.version }} components={{ code: <code /> }} />
                  </AlertDescription>
                </Alert>
              ) : null}
              {error ? (
                <div className="cluster-install-error" role="alert">
                  <p>{error.message}</p>
                  <Button
                    type="button"
                    onClick={() => {
                      install.reset();
                      void source.refetch();
                      if (choice !== known.serverId) void mapped.refetch();
                    }}
                  >
                    Retry
                  </Button>
                </div>
              ) : null}
              {!context && !error ? <output>Loading this server’s app configuration…</output> : null}
              {user.operator ? (
                cluster.data?.role === 'member' ? (
                  <p>Install apps from the cluster’s admin server.</p>
                ) : installedThere ? (
                  <p>{whyNotAgain(context?.status, targetName)}</p>
                ) : context && !catalogueInstallAllowed(context.info) ? (
                  <p>
                    This app is not available for installation on {targetName}. {context.info.compatibility?.reasons.join(' ')}
                  </p>
                ) : context ? (
                  <InstallForm
                    key={`${choice}:${context.info.urn}`}
                    formFields={context.info.form_fields}
                    info={context.info}
                    formId={formId}
                    initialValues={choice === serverId && context.info.urn === listedUrn ? initialValues : undefined}
                    targetSettings={context.settings}
                    getTargetPort={() => clusterRequest(`/servers/${encodeURIComponent(choice)}/read/install-port`)}
                    loading={install.isPending}
                    onSubmit={(values) => install.mutate(values)}
                  />
                ) : null
              ) : (
                <p>An operator account is required to install apps on paired servers.</p>
              )}
            </DialogDescription>
          </ScrollArea>
          {canInstall ? (
            <DialogFooter>
              <InstallFormButtons loading={install.isPending} formId={formId} />
            </DialogFooter>
          ) : null}
        </DialogContent>
      </Dialog>
      <ServerSelector
        open={isOpen && selecting}
        onOpenChange={setSelecting}
        selectedId={choice}
        purpose="install"
        returnFocus={() => opener.current}
        onSelect={(id) => {
          if (!install.isPending) {
            setChoice(id);
            install.reset();
          }
        }}
      />
    </>
  );
}
