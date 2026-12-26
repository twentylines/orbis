import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import type { CoreUpdateStatus } from '@/desktop/core-update-state';
import { showCachedLook } from '@/desktop/cached-look';
import { setLook } from '@/modules/themes/active-look';
import { endSavedScreen, readSavedLook, takeOffSavedLook, wearSavedLook, type SavedLook } from '@/modules/themes/loader/saved-look';
import { rememberCoverPerson } from '@/modules/themes/session/session-cover';
import { SessionCoverHost } from '@/modules/themes/session/session-cover-host';
import { createSessionScreen } from '@/modules/themes/session/session-screen';
import { sentinelRequest } from './sentinel-access';
import { SentinelStandby } from './sentinel-standby';

const patience = 1500;
const inTime = <T,>(answer: Promise<T>) =>
  Promise.race([answer.catch(() => undefined), new Promise<undefined>((done) => setTimeout(() => done(undefined), patience))]);

function wear(saved: SavedLook) {
  wearSavedLook(saved);
  rememberCoverPerson({ server: saved.server });
  setLook({
    id: saved.id,
    windows: false,
    categories: 'cards',
    theme: {
      name: saved.name,
      identity: saved.id,
      mode: saved.mode,
      scheme: saved.scheme,
      decides: new Set(),
      only: null,
      pages: {},
      screens: { shutdown: createSessionScreen('shutdown', saved.shutdown, (path) => saved.pictures[path]) },
      paint: () => () => undefined,
      appearance: (own) => own,
    },
  });
}

/** The page of Sentinel as it is without a theme. */
function undress() {
  setLook(null);
  if (takeOffSavedLook()) showCachedLook();
}

/** What stands at every address while the dashboard is away. It keeps the look this browser had last. */
export function Standby() {
  const client = useQueryClient();
  const [shown, setShown] = useState(false);
  useEffect(() => {
    let current = true;
    void inTime(sentinelRequest<CoreUpdateStatus>('status')).then((status) => {
      if (!current) return;
      if (status) client.setQueryData(['standby-status'], status);
      try {
        const saved = readSavedLook();
        if (saved) wear(saved);
        else undress();
      } catch (error) {
        undress();
        console.error('The look could not be shown, so Orbis shows its own screen.', error);
      }
      setShown(true);
    });
    return () => {
      current = false;
    };
  }, [client]);
  useEffect(() => {
    if (shown) void endSavedScreen();
  }, [shown]);
  if (!shown) return null;
  return (
    <>
      <SentinelStandby undress={undress} />
      <SessionCoverHost />
    </>
  );
}
