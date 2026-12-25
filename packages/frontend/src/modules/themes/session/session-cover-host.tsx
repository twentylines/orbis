import { useLayoutEffect } from 'react';
import { ErrorBoundary } from 'react-error-boundary';
import { useLook } from '../active-look';
import { closeCover, drawsCover, useCover } from './session-cover';

/** Stands outside everything else, because the page below goes while the server is away. Without a theme it draws nothing. */
export function SessionCoverHost() {
  const cover = useCover();
  const look = useLook();
  const Screen = cover && look && drawsCover(cover) ? look.theme?.screens?.[cover.template] : undefined;
  const done = cover?.ready && !Screen ? cover.id : undefined;
  useLayoutEffect(() => {
    if (done !== undefined) closeCover(done);
  }, [done]);
  if (!cover || !Screen) return null;
  return (
    <ErrorBoundary
      key={cover.id}
      fallback={null}
      onError={(error) => {
        console.error(`The ${cover.template} screen of this theme broke, so Orbis shows its own.`, error);
        closeCover(cover.id, true);
      }}
    >
      <Screen cover={cover} />
    </ErrorBoundary>
  );
}
