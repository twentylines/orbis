import { type ComponentProps, type RefObject, useId, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { Trans } from 'react-i18next';
import { Alert, AlertDescription } from '@/components/ui/Alert/Alert';
import { getInstalledAppsQueryKey } from '@/api-client/@tanstack/react-query.gen';
import { useAppContext } from '@/context/app-context';
import type { AppInfo } from '@/types/app.types';
import { Button } from '@/components/ui/Button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/Select/Select';
import { useThemed } from '@/modules/themes/theme-box';
import { InstallForm, type FormValues, type InstallSettings } from '@/modules/app/components/install-form/install-form';
import { InstallPopup } from '@/modules/app/components/dialogs/install-dialog/install-popup';
import { AppSourceSwitch, sourceChoices, storeLabel, type AppSourceEntry } from '@/modules/app/components/app-source/app-source';
import { clusterRequest, useCluster } from './cluster';
import { confirmDiscard } from './confirmation';
import { useUnsavedWork } from './page-frame';
import { ServerCards } from './server-cards';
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

function StoreChoice(props: ComponentProps<typeof AppSourceSwitch>) {
  if (!useThemed())
    return (
      <div className="cluster-install-store">
        <span>Store</span>
        <AppSourceSwitch {...props} />
      </div>
    );
  return (
    <Select value={props.urn} onValueChange={props.onChoose} disabled={props.disabled}>
      <SelectTrigger label="Store" className="mb-3">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {props.sources.map(({ urn, store }) => (
          <SelectItem key={urn} value={urn}>
            {storeLabel(store)}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

export function ClusterInstallDialog({
  urn: listedUrn,
  sources = [],
  serverId,
  name,
  initialValues,
  anchor,
  isOpen,
  onClose,
}: {
  urn: string;
  sources?: AppSourceEntry[];
  serverId: string;
  name: string;
  initialValues?: Record<string, unknown>;
  anchor?: RefObject<HTMLElement | null>;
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
  const [edited, setEdited] = useState(false);
  const busy = install.isPending;
  useUnsavedWork(isOpen && edited && !busy);
  const close = async () => {
    if (busy) return;
    if (!edited || (await confirmDiscard('Your installation options will be lost.'))) onClose();
  };

  // What was shown stays until the other server has answered, so that nothing jumps.
  const last = useRef<{ choice: string; name: string; context: InstallContext; choices: AppSourceEntry[]; installed: boolean }>(undefined);
  if (context) last.current = { choice, name: targetName, context, choices, installed: Boolean(installedThere) };
  const shown = error && !context ? undefined : last.current;
  const waiting = !error && (!context || contextQuery.isFetching);
  let refusal: string | undefined;
  if (!user.operator) refusal = 'An operator account is required to install apps on paired servers.';
  else if (cluster.data?.role === 'member') refusal = 'Install apps from the cluster’s admin server.';
  else if (shown?.installed) refusal = whyNotAgain(shown.context.status, shown.name);
  else if (shown && !catalogueInstallAllowed(shown.context.info))
    refusal = `This app is not available for installation on ${shown.name}. ${shown.context.info.compatibility?.reasons.join(' ') ?? ''}`.trim();

  const info = shown?.context.info;
  const store = shown?.context.sources?.find((entry) => entry.urn === info?.urn)?.store ?? info?.urn.split(':')[1];
  let about = info && `Version ${info.version}${shown.choices.length ? '' : ` from ${storeLabel(store)}`}`;
  if (error && !about) about = `On ${targetName}`;

  return (
    <InstallPopup
      name={info?.name ?? name}
      about={about}
      anchor={anchor}
      formId={formId}
      isOpen={isOpen}
      onClose={() => void close()}
      waiting={waiting}
      busy={busy}
      refused={!canInstall}
      above={
        cluster.data?.role !== 'member' && (cluster.data?.servers.length ?? 0) > 1 ? (
          <div className="cluster-install-servers">
            <ServerCards
              low
              label="Install on"
              selectedId={choice}
              disabled={busy}
              onSelect={(id) => {
                setChoice(id);
                install.reset();
              }}
            />
          </div>
        ) : null
      }
      step={refusal ?? (shown ? `${shown.choice}:${shown.context.info.urn}` : 'error')}
    >
      {error || refusal || shown ? (
        <>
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
          {refusal ? <p className="cluster-install-refusal">{refusal}</p> : null}
          {shown && !refusal ? (
            <div inert={!context}>
              {shown.choices.length ? (
                <StoreChoice
                  sources={shown.choices}
                  urn={shown.context.info.urn}
                  disabled={busy}
                  onChoose={(next) => {
                    setKnown({ serverId: choice, urn: next, sources: offered });
                    install.reset();
                  }}
                />
              ) : null}
              {shown.context.info.force_pull ? (
                <Alert variant="warning">
                  <AlertDescription>
                    <Trans
                      i18nKey="APP_INSTALL_FORM_FORCE_PULL_WARNING"
                      values={{ tag: shown.context.info.version }}
                      components={{ code: <code /> }}
                    />
                  </AlertDescription>
                </Alert>
              ) : null}
              <InstallForm
                compact
                key={`${shown.choice}:${shown.context.info.urn}`}
                formFields={shown.context.info.form_fields}
                info={shown.context.info}
                formId={formId}
                initialValues={shown.choice === serverId && shown.context.info.urn === listedUrn ? initialValues : undefined}
                targetSettings={shown.context.settings}
                getTargetPort={() => clusterRequest(`/servers/${encodeURIComponent(shown.choice)}/read/install-port`)}
                loading={busy}
                onDirtyChange={setEdited}
                onSubmit={(values) => install.mutate(values)}
              />
            </div>
          ) : null}
        </>
      ) : null}
    </InstallPopup>
  );
}
