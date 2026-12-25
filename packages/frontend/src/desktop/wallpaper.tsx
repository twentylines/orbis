import { useUserContext } from '@/context/user-context';
import toast from 'react-hot-toast';
import { useRef } from 'react';
import { useDesktopPreferences } from './preferences';
import { WallpaperLayer } from './wallpaper-layer';
import { useLook } from '@/modules/themes/active-look';

const unavailable = () =>
  toast.error('Your uploaded wallpaper could not be loaded. Replace it or choose another wallpaper in Appearance.', { id: 'wallpaper-unavailable' });

export function DesktopWallpaper() {
  const picture = useLook()?.theme?.wallpaper;
  return picture === undefined ? <ChosenWallpaper /> : <ThemeWallpaper picture={picture} />;
}

function ThemeWallpaper({ picture }: { picture: string | null }) {
  return (
    <div className="desktop-wallpaper-layer theme-wallpaper" part="wallpaper" data-wallpaper-state="ready" aria-hidden="true">
      {picture ? <div style={{ backgroundImage: `url("${picture}")` }} /> : null}
    </div>
  );
}

function ChosenWallpaper() {
  const { preferences, wallpaperRevision, onboardingGeneration, revealWallpaper } = useDesktopPreferences();
  const { isLoggedIn, sessionEpoch } = useUserContext();
  const privacy = useRef({ sessionEpoch, key: 0 });
  if (privacy.current.sessionEpoch !== sessionEpoch) privacy.current = { sessionEpoch, key: privacy.current.key + 1 };
  return (
    <WallpaperLayer
      key={`${privacy.current.key}:${onboardingGeneration ?? 'none'}`}
      choice={preferences}
      authenticated={isLoggedIn}
      revision={wallpaperRevision}
      onUnavailable={isLoggedIn ? unavailable : undefined}
      automaticColours={preferences.appearance.wallpaperColours}
      onReveal={revealWallpaper}
    />
  );
}
