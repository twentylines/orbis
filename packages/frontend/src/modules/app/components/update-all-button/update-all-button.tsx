import { useErrorToast } from '@/lib/hooks/use-error-toast';
import { batchUpdateChanged } from '@/desktop/app-event-cache';
import { getInstalledAppsOptions, updateAllAppsMutation } from '@/api-client/@tanstack/react-query.gen';
import { Button } from '@/components/ui/Button';
import { Dialog, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { ActionConfirmationChoices } from '@/components/ui/Dialog/ActionConfirmationChoices';
import { NamedChoices } from '@/components/ui/Dialog/NamedChoices';
import { AnchoredDialogContent } from '@/components/ui/Dialog/AnchoredDialogContent';
import { useDisclosure } from '@/lib/hooks/use-disclosure';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ClusterServer } from '@/desktop/cluster';
import { useClusterApps, usePairedServers } from '@/desktop/paired-apps';
import { isAppUpdateAvailable } from '@/modules/updates/pages/app-update-available';
import { type Elsewhere, onEvery, waitsToo } from '@/modules/updates/pages/update-question';
import { updateAppsOn } from '@/desktop/cluster-app-updates';
import { useRef, useState, type RefObject } from 'react';
import toast from 'react-hot-toast';
import { useTranslation } from 'react-i18next';

type UpdateAll = { anchor: RefObject<HTMLElement | null>; isOpen: boolean; onClose: () => void };

function useUpdateAll(onClose: () => void) {
  const { t } = useTranslation();
  const showError = useErrorToast();
  return useMutation({
    meta: { invalidates: batchUpdateChanged },
    ...updateAllAppsMutation(),
    onMutate: onClose,
    onSuccess: (result) => {
      if (result?.skipped?.length) toast(result.skipped.join('\n'), { duration: 8000 });
      else toast.loading(t('MY_APPS_UPDATE_ALL_IN_PROGRESS'), { duration: 3000 });
    },
    onError: showError,
  });
}

function UpdateAllQuestion({
  anchor,
  isOpen,
  onClose,
  pending,
  confirm,
  places,
  only,
  elsewhere,
}: UpdateAll & {
  pending: boolean;
  confirm: () => void;
  places?: string;
  /** The server the button belongs to, when others wait as well. */
  only?: string;
  elsewhere?: Elsewhere;
}) {
  const { t } = useTranslation();
  return (
    <Dialog
      modal={false}
      open={isOpen}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <AnchoredDialogContent action anchor={anchor}>
        <DialogHeader>
          <DialogTitle>{t('MY_APPS_UPDATE_ALL_FORM_TITLE')}</DialogTitle>
        </DialogHeader>
        <DialogDescription>
          {elsewhere ? `${waitsToo(elsewhere.names, 'app updates')} ` : ''}
          {places
            ? `Apps on ${places} may restart during the update.`
            : t('MY_APPS_UPDATE_ALL_RESTART', { defaultValue: 'Apps may restart during the update.' })}
        </DialogDescription>
        {elsewhere ? (
          <NamedChoices
            cancelLabel={t('CANCEL')}
            onCancel={onClose}
            choices={[
              { label: `Only ${only}`, onChoose: confirm, disabled: pending },
              { label: onEvery(elsewhere.names), onChoose: elsewhere.run, disabled: pending },
            ]}
          />
        ) : (
          <ActionConfirmationChoices
            cancelLabel={t('CANCEL')}
            confirmLabel={t('MY_APPS_UPDATE_ALL_FORM_SUBMIT')}
            onCancel={onClose}
            onConfirm={confirm}
            pending={pending}
          />
        )}
      </AnchoredDialogContent>
    </Dialog>
  );
}

type Places = { here?: boolean; servers?: { id: string; name: string }[] };

/** Updates the apps of this server and of the paired ones at once. */
function useUpdateEverywhere(close: () => void, { here = true, servers = [] }: Places) {
  const updateAll = useUpdateAll(close);
  const queryClient = useQueryClient();
  const updatePaired = useMutation({
    meta: { invalidates: false },
    mutationFn: async () => {
      const outcomes = await updateAppsOn(servers);
      for (const { server, message } of outcomes.filter(({ failed }) => failed)) toast.error(`${server}: ${message}`, { duration: 8000 });
      await queryClient.invalidateQueries({
        predicate: ({ queryKey }) => queryKey[0] === 'tasks' || (queryKey[0] === 'cluster-server' && queryKey[2] === 'apps'),
      });
    },
  });
  return {
    pending: updateAll.isPending || updatePaired.isPending,
    places: servers.length ? new Intl.ListFormat('en').format([...servers.map(({ name }) => name), ...(here ? ['this server'] : [])]) : undefined,
    confirm: () => {
      close();
      if (here) updateAll.mutate({});
      if (servers.length) updatePaired.mutate();
    },
  };
}

/** The question outside of the Updates page, where the servers with an update are not known yet. */
export function useUpdateAllQuestion({ isOpen, onClose }: Pick<UpdateAll, 'isOpen' | 'onClose'>) {
  const own = useQuery(getInstalledAppsOptions()).data?.installed;
  // A server that was named in the question stays in it, so that a yes never means another one.
  const named = useRef(new Map<string, ClusterServer>());
  const paired = useClusterApps(usePairedServers(), { needed: isOpen, health: false });
  for (const { server, inventory, stale, apps } of paired)
    if (!stale && inventory?.actions?.includes('update') && apps.some(({ updateAvailable }) => updateAvailable)) named.current.set(server.id, server);
  const servers = [...named.current.values()];
  return useUpdateEverywhere(onClose, { here: !servers.length || Boolean(own?.some(isAppUpdateAvailable)), servers });
}

export function UpdateAllDialog(props: UpdateAll) {
  return <UpdateAllQuestion {...props} {...useUpdateAllQuestion(props)} />;
}

type Waiting = { id: string; name: string; local: boolean };
const placesOf = (servers: Waiting[]): Places => ({ here: servers.some(({ local }) => local), servers: servers.filter(({ local }) => !local) });

/** Updates the apps of one server, or of the others that wait as well. */
export const UpdateAllButton = ({ server, others }: { server: Waiting; others: Waiting[] }) => {
  const { t } = useTranslation();
  const { isOpen, open, close } = useDisclosure();
  const anchor = useRef<HTMLButtonElement>(null);
  const [asked, setAsked] = useState({ server, others });
  const one = useUpdateEverywhere(close, placesOf([asked.server]));
  const every = useUpdateEverywhere(close, placesOf([asked.server, ...asked.others]));
  const pending = one.pending || every.pending;
  return (
    <>
      <UpdateAllQuestion
        anchor={anchor}
        isOpen={isOpen}
        onClose={close}
        pending={pending}
        confirm={one.confirm}
        only={asked.server.name}
        elsewhere={asked.others.length ? { names: asked.others.map(({ name }) => name), run: every.confirm } : undefined}
      />
      <Button
        ref={anchor}
        className="update-all-button"
        intent="success"
        aria-haspopup="dialog"
        disabled={pending}
        onClick={() => {
          setAsked({ server, others });
          open();
        }}
      >
        {t('MY_APPS_UPDATE_ALL_FORM_SUBMIT')}
      </Button>
    </>
  );
};
