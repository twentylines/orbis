import './lock-screen.css';
import type { SignInLock } from '@runtipi/common/schemas/signed-in';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { prefersReducedMotion } from '@/desktop/motion-setting';

type Closed = Exclude<SignInLock, { lock: null }>;

function useWords(lock: Closed) {
  const { t } = useTranslation();
  const device = lock.lock === 'device';
  const signedIn = device || lock.keepSignedIn;
  return {
    title: t(device ? 'AUTH_ERROR_DEVICE_LOCKED' : 'AUTH_ERROR_LOCKDOWN'),
    detail: device ? lock.address : t('AUTH_LOCKDOWN_DETAIL'),
    settings: signedIn ? t(device ? 'AUTH_LOCK_UNLOCK' : 'AUTH_LOCK_END') : null,
    run: t(signedIn ? 'AUTH_LOCK_OR_RUN' : 'AUTH_LOCK_RUN'),
  };
}
const command = 'orbis unlock';

/** The same inside the sign-in window of a theme. */
export function LockedStage({ lock }: { lock: SignInLock }) {
  return lock.lock ? <LockedWords lock={lock} /> : null;
}
function LockedWords({ lock }: { lock: Closed }) {
  const { title, detail, settings, run } = useWords(lock);
  return (
    <div className="desktop-auth-locked">
      <h2 part="login.title" className="desktop-auth-heading" data-auth-focus="" tabIndex={-1}>
        {title}
      </h2>
      {detail ? <p part="login.text">{detail}</p> : null}
      <p part="login.text">
        {settings}
        {settings ? <br /> : null}
        {run} <strong>{command}</strong>
      </p>
    </div>
  );
}

const LEAVE = 900;
export function LockScreen({ lock }: { lock: SignInLock }) {
  const [shown, setShown] = useState<Closed | null>(lock.lock ? lock : null);
  if (lock.lock && lock !== shown) setShown(lock);
  const leaving = !lock.lock && shown !== null;
  useEffect(() => {
    if (!leaving) return;
    const timer = setTimeout(() => setShown(null), prefersReducedMotion() ? 0 : LEAVE);
    return () => clearTimeout(timer);
  }, [leaving]);
  return shown ? createPortal(<Screen lock={shown} leaving={leaving} />, document.body) : null;
}

function Screen({ lock, leaving }: { lock: Closed; leaving: boolean }) {
  const { title, detail, settings, run } = useWords(lock);
  const heading = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => {
    const root = document.documentElement;
    if (leaving) return;
    root.dataset.orbisLocked = '';
    return () => {
      delete root.dataset.orbisLocked;
    };
  }, [leaving]);
  useEffect(() => heading.current?.focus({ preventScroll: true }), []);
  return (
    <main className="orbis-lock" data-leaving={leaving || undefined} aria-labelledby="orbis-lock-title">
      <div className="orbis-lock-top">
        <svg className="orbis-lock-glyph" viewBox="0 0 48 60" aria-hidden="true">
          <path className="orbis-lock-shackle" d="M12 30V17a12 12 0 0 1 24 0v13" />
          <rect x="4" y="26" width="40" height="32" rx="9" />
        </svg>
        <h1 id="orbis-lock-title" ref={heading} tabIndex={-1}>
          {title}
        </h1>
        {detail ? <p>{detail}</p> : null}
      </div>
      <div className="orbis-lock-ways">
        {settings ? <p>{settings}</p> : null}
        <p>
          {run} <code>{command}</code>
        </p>
      </div>
    </main>
  );
}
