import { useCallback, useState } from 'react';
import { ActionConfirmationChoices } from '@/components/ui/Dialog/ActionConfirmationChoices';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/Dialog/Dialog';
import type { AppLaunchRequest } from './app-window-state';

const approved = new Set<string>();

function remembered(key: string) {
  if (approved.has(key)) return true;
  try {
    return localStorage.getItem(key) === 'yes';
  } catch {
    return false;
  }
}

export function useReviewedAppLaunch(launch: (request: AppLaunchRequest, tab?: boolean) => boolean) {
  const [review, setReview] = useState<{ request: AppLaunchRequest; tab: boolean; key: string; origin: string }>();
  const openApp = useCallback(
    (request: AppLaunchRequest, tab = false) => {
      if (request.pairedServer && request.launchUrl) {
        const origin = new URL(request.launchUrl).origin;
        const key = `orbis-paired-address:${request.pairedServer.id}:${origin}`;
        if (!remembered(key)) {
          setReview({ request, tab, key, origin });
          return true;
        }
      }
      return launch(request, tab);
    },
    [launch],
  );
  const close = () => setReview(undefined);
  const confirm = () => {
    if (!review) return;
    try {
      localStorage.setItem(review.key, 'yes');
    } catch {
      approved.add(review.key);
    }
    close();
    launch(review.request, review.tab);
  };
  const confirmation = (
    <Dialog open={!!review} onOpenChange={close}>
      <DialogContent size="sm" kind="question" presentation="confirmation" hideClose>
        <DialogHeader>
          <DialogTitle>Open {review?.origin}?</DialogTitle>
        </DialogHeader>
        <DialogDescription>Only continue if you recognize this address for {review?.request.serverName}.</DialogDescription>
        <ActionConfirmationChoices cancelLabel="Cancel" confirmLabel="Open" onCancel={close} onConfirm={confirm} />
      </DialogContent>
    </Dialog>
  );
  return { openApp, confirmation };
}
