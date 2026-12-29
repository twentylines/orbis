import { WorkProgress } from '@/components/progress-number/work-progress';
import { useDecided } from '@/modules/themes/active-look';
import { isSha256 } from '@/lib/identifiers';
import { dashboardFetch } from '@/lib/dashboard-session-transport';
import { useDesktopPreferences } from '@/desktop/preferences';
import { useUserContext } from '@/context/user-context';
import { visibleThemePresets, presetLabels, presetWallpaperPreviews } from '@/desktop/wallpaper-presets';
import { Button } from '@/components/ui/Button';
import { SettingCard, SettingChoiceRow, SettingRow, SettingSwitchRow } from '../components/setting-rows/setting-rows';
import { IconPhoto } from '@tabler/icons-react';
import { rememberBrowserWallpaper, forgetBrowserWallpaper } from '@/desktop/wallpaper-cache';
import { checkWallpaper, sendWallpaper, wallpaperRequestError } from '@/desktop/wallpaper-upload';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useWallpaperImage } from '@/desktop/wallpaper-layer';
import { AppearanceRange } from './appearance-controls';

const fits = [
  { value: 'cover', label: 'Fill the screen' },
  { value: 'contain', label: 'Whole image' },
] as const;

export function WallpaperSettings() {
  const { preferences, updateAppearance, commitWallpaperChoice, wallpaperRevision, refreshWallpaper } = useDesktopPreferences();
  const { sessionAbortSignal } = useUserContext();
  const value = preferences.appearance;
  const hasPresets = !useDecided().has('palette');
  const matched = preferences.wallpaperMode === 'theme';
  const matchesPreset = matched && hasPresets;
  const [uploaded, setUploaded] = useState<string | null>(value.wallpaperImage);
  const [infoAttempt, setInfoAttempt] = useState(0);
  const [operation, setOperation] = useState<'checking' | 'uploading' | 'removing' | 'applying' | null>(null);
  const busy = operation !== null;
  const [progress, setProgress] = useState<number | null>(null);
  const [tone, setTone] = useState<'status' | 'error' | 'success'>('status');
  const [infoError, setInfoError] = useState('');
  const [message, setMessage] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const request = useRef<AbortController | null>(null);
  const mounted = useRef(true);
  const mutationRevision = useRef(0);
  const initialImage = useRef(value.wallpaperImage);
  const choosing = useRef(false);

  const imageUnavailable = useCallback(() => {
    setTone('error');
    setMessage('Uploaded image is unavailable. Replace it or choose another wallpaper.');
  }, []);
  const uploadedPreview = useWallpaperImage(
    matchesPreset ? null : uploaded,
    preferences.wallpaperMode !== 'custom' || value.wallpaperImage !== uploaded,
    wallpaperRevision,
    imageUnavailable,
  );

  useEffect(() => {
    initialImage.current = value.wallpaperImage;
    if (value.wallpaperImage) setUploaded(value.wallpaperImage);
  }, [value.wallpaperImage]);
  useEffect(() => {
    if (matchesPreset) return;
    const controller = new AbortController();
    const revision = mutationRevision.current;
    void dashboardFetch(`/api/desktop-preferences/wallpaper/info?refresh=${infoAttempt}`, {
      credentials: 'include',
      cache: 'no-store',
      signal: controller.signal,
    })
      .then(async (response) => {
        if (!response.ok) throw new Error(wallpaperRequestError(response.status, await response.json().catch(() => null)));
        const info: unknown = await response.json();
        if (controller.signal.aborted || revision !== mutationRevision.current) return;
        if (info && typeof info === 'object' && 'available' in info && info.available === false) {
          setInfoError(initialImage.current ? 'The server copy of your wallpaper is unavailable. Upload it again to keep it on your account.' : '');
          return;
        }
        if (!info || typeof info !== 'object' || !('hash' in info) || !isSha256(info.hash))
          throw new Error('The server returned invalid wallpaper information.');
        setUploaded(initialImage.current ?? info.hash);
        setInfoError('');
      })
      .catch((error) => {
        if (!controller.signal.aborted && revision === mutationRevision.current)
          setInfoError(error instanceof Error ? error.message : 'Uploaded wallpaper could not be loaded.');
      });
    return () => {
      controller.abort();
    };
  }, [infoAttempt, matchesPreset]);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      request.current?.abort();
    };
  }, []);

  const chooseWallpaper = async (patch: Parameters<typeof commitWallpaperChoice>[0], refresh = false) => {
    if (busy || request.current || choosing.current) return;
    choosing.current = true;
    setOperation('applying');
    setTone('status');
    setMessage('Applying wallpaper…');
    try {
      await commitWallpaperChoice(patch);
      if (sessionAbortSignal.aborted || !mounted.current) return;
      if (refresh) refreshWallpaper();
      setMessage('');
    } catch {
      if (!sessionAbortSignal.aborted && mounted.current) {
        setTone('error');
        setMessage('Could not apply this wallpaper. Try again.');
      }
    } finally {
      choosing.current = false;
      if (mounted.current) setOperation(null);
    }
  };

  const upload = async (file?: File) => {
    if (!file || busy || request.current) return;
    setOperation('checking');
    setProgress(null);
    setTone('status');
    setInfoError('');
    mutationRevision.current += 1;
    setMessage('Checking image…');
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, sessionAbortSignal]);
    request.current = controller;
    const timeout = window.setTimeout(() => controller.abort(new DOMException('Upload timed out', 'TimeoutError')), 120000);
    try {
      const mime = await checkWallpaper(file, signal);
      setOperation('uploading');
      setMessage('Uploading image…');
      const hash = await sendWallpaper(file, signal, setProgress);
      const remembered = await rememberBrowserWallpaper(hash, new Blob([file], { type: mime }));
      signal.throwIfAborted();
      if (!mounted.current) return;
      setUploaded(hash);
      initialImage.current = hash;
      await commitWallpaperChoice({ wallpaperMode: 'custom', appearance: { wallpaperImage: hash } });
      signal.throwIfAborted();
      refreshWallpaper();
      setTone('success');
      setMessage(
        remembered
          ? 'Wallpaper uploaded. This browser will remember it for sign-in.'
          : 'Wallpaper uploaded. This browser could not remember it for sign-in.',
      );
    } catch (error) {
      if (mounted.current && !sessionAbortSignal.aborted) {
        setTone('error');
        setMessage(
          controller.signal.reason?.name === 'TimeoutError'
            ? 'Upload timed out. Check the connection and try again.'
            : error instanceof Error && !['EncodingError', 'TypeError'].includes(error.name)
              ? error.message
              : 'This image could not be opened. Choose a readable PNG, JPEG or WebP image.',
        );
      }
    } finally {
      window.clearTimeout(timeout);
      if (mounted.current) setOperation(null);
      if (request.current === controller) request.current = null;
    }
  };

  const remove = async () => {
    if (busy || request.current) return;
    setOperation('removing');
    setTone('status');
    setMessage('Removing uploaded image…');
    setInfoError('');
    mutationRevision.current += 1;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, sessionAbortSignal]);
    request.current = controller;
    const timeout = window.setTimeout(() => controller.abort(new DOMException('Request timed out', 'TimeoutError')), 30000);
    try {
      const response = await dashboardFetch('/api/desktop-preferences/wallpaper', { method: 'DELETE', credentials: 'include', signal });
      if (!response.ok) throw new Error(wallpaperRequestError(response.status, await response.json().catch(() => null)));
      await forgetBrowserWallpaper();
      signal.throwIfAborted();
      if (!mounted.current) return;
      setUploaded(null);
      initialImage.current = null;
      updateAppearance({ wallpaperImage: null });
      refreshWallpaper();
      setTone('success');
      setMessage('Uploaded wallpaper removed from this account and browser.');
    } catch (error) {
      if (mounted.current && !sessionAbortSignal.aborted) {
        setTone('error');
        setMessage(
          controller.signal.reason?.name === 'TimeoutError'
            ? 'Removal timed out. Check the connection and try again.'
            : error instanceof TypeError
              ? 'Wallpaper could not be removed. Check the connection and try again.'
              : error instanceof Error
                ? error.message
                : 'Wallpaper could not be removed.',
        );
      }
    } finally {
      window.clearTimeout(timeout);
      if (mounted.current) setOperation(null);
      if (request.current === controller) request.current = null;
    }
  };

  return (
    <SettingCard id="appearance-wallpaper" title="Wallpaper">
      {hasPresets ? (
        <SettingSwitchRow
          label="Match the colour preset"
          checked={matchesPreset}
          disabled={busy}
          onCheckedChange={(enabled) =>
            void chooseWallpaper({
              wallpaperMode: enabled ? 'theme' : 'custom',
              wallpaperPreset: preferences.wallpaperPreset ?? (!enabled && !value.wallpaperImage ? preferences.preset : null),
            })
          }
          before={
            matchesPreset ? (
              <span
                role="img"
                aria-label="Current wallpaper preview"
                className="appearance-matched-wallpaper"
                style={{ backgroundImage: `url("${presetWallpaperPreviews[preferences.preset]}")` }}
              />
            ) : null
          }
        />
      ) : null}
      {matchesPreset ? null : (
        <>
          <div className="appearance-wallpapers">
            {visibleThemePresets.map((preset) => (
              <button
                part="list.item"
                key={preset}
                type="button"
                className="appearance-wallpaper"
                disabled={busy}
                aria-pressed={
                  matched
                    ? preferences.preset === preset
                    : !value.wallpaperImage &&
                      (preferences.wallpaperPreset ?? ({ sandstone: 'stone', tidal: 'ocean', canopy: 'forest' } as const)[preferences.wallpaper]) ===
                        preset
                }
                onClick={() => void chooseWallpaper({ wallpaperMode: 'custom', wallpaperPreset: preset, appearance: { wallpaperImage: null } })}
              >
                <span className="appearance-wallpaper-preview" aria-hidden="true">
                  <img
                    src={presetWallpaperPreviews[preset]}
                    alt=""
                    loading="lazy"
                    decoding="async"
                    style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block', borderRadius: 'inherit' }}
                  />
                </span>
                <strong part="list.item.label">{presetLabels[preset]}</strong>
              </button>
            ))}
            {uploaded ? (
              <button
                part="list.item"
                type="button"
                className="appearance-wallpaper"
                disabled={busy}
                aria-pressed={preferences.wallpaperMode === 'custom' && value.wallpaperImage === uploaded}
                onClick={() => void chooseWallpaper({ wallpaperMode: 'custom', appearance: { wallpaperImage: uploaded } }, true)}
              >
                <span className="appearance-wallpaper-preview appearance-upload-preview">
                  <IconPhoto size={24} aria-hidden="true" />
                  {uploadedPreview.source ? (
                    <img key={uploadedPreview.source} src={uploadedPreview.source} alt="" onError={uploadedPreview.unavailable} />
                  ) : null}
                </span>
                <strong part="list.item.label">Your image</strong>
              </button>
            ) : null}
          </div>
          <SettingRow
            label="Your image"
            detail="PNG, JPEG or WebP, up to 32 MB"
            problem={
              <div className="appearance-upload-status" data-tone={infoError && !message ? 'error' : tone} aria-busy={operation !== null}>
                {operation === 'checking' || operation === 'uploading' || operation === 'removing' ? (
                  <WorkProgress
                    label={operation === 'removing' ? 'Removing wallpaper' : 'Uploading wallpaper'}
                    value={operation === 'uploading' && progress !== null ? progress : undefined}
                  >
                    <progress
                      max={100}
                      value={operation === 'uploading' && progress !== null ? progress : undefined}
                      aria-label={operation === 'removing' ? 'Removing wallpaper' : 'Uploading wallpaper'}
                    />
                  </WorkProgress>
                ) : null}
                <output id="wallpaper-upload-status" className="appearance-upload-message" aria-live="polite">
                  {message || infoError}
                </output>
                {infoError && !busy ? (
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => {
                      setMessage('');
                      setInfoAttempt((attempt) => attempt + 1);
                    }}
                  >
                    Try again
                  </Button>
                ) : null}
              </div>
            }
          >
            {uploaded || value.wallpaperImage ? (
              <Button type="button" variant="outline" disabled={busy} onClick={() => void remove()}>
                Remove
              </Button>
            ) : null}
            <Button type="button" variant="outline" disabled={busy} aria-describedby="wallpaper-upload-status" onClick={() => input.current?.click()}>
              {operation === 'checking'
                ? 'Checking…'
                : operation === 'uploading'
                  ? `Uploading${progress === null ? '…' : ` ${progress}%`}`
                  : uploaded
                    ? 'Replace'
                    : 'Upload'}
            </Button>
            <input
              ref={input}
              type="file"
              accept="image/png,image/jpeg,image/webp"
              aria-label="Upload wallpaper image"
              hidden
              onChange={(event) => {
                void upload(event.target.files?.[0]);
                event.target.value = '';
              }}
            />
          </SettingRow>
          <fieldset className="setting-rows" disabled={busy}>
            <SettingChoiceRow
              label="Size"
              value={value.wallpaperFit}
              options={fits}
              onChange={(wallpaperFit) => updateAppearance({ wallpaperFit })}
            />
            <AppearanceRange
              label="Horizontal position"
              value={value.wallpaperX}
              max={100}
              onChange={(wallpaperX) => updateAppearance({ wallpaperX })}
            />
            <AppearanceRange
              label="Vertical position"
              value={value.wallpaperY}
              max={100}
              onChange={(wallpaperY) => updateAppearance({ wallpaperY })}
            />
            <AppearanceRange label="Dim" value={value.wallpaperDim} max={70} onChange={(wallpaperDim) => updateAppearance({ wallpaperDim })} />
            <AppearanceRange
              label="Blur"
              value={value.wallpaperBlur}
              max={24}
              unit="px"
              onChange={(wallpaperBlur) => updateAppearance({ wallpaperBlur })}
            />
            <SettingRow label="Usual size and position">
              <Button
                type="button"
                variant="outline"
                onClick={() => updateAppearance({ wallpaperFit: 'cover', wallpaperX: 50, wallpaperY: 0, wallpaperDim: 0, wallpaperBlur: 0 })}
              >
                Reset
              </Button>
            </SettingRow>
          </fieldset>
        </>
      )}
      {matchesPreset && message ? (
        <output className="setting-quiet" aria-live="polite">
          {message}
        </output>
      ) : null}
    </SettingCard>
  );
}
