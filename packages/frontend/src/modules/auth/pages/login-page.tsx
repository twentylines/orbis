import { canRestoreDashboardSession, dashboardFetch } from '@/lib/dashboard-session-transport';
import { useSignInBoot } from '@/components/startup/use-sign-in-boot';
import { firstSetupAfterSignIn } from '@/components/startup/sign-in-onboarding';
import {
  currentAuthenticatedSessionId,
  endDesktopSessionEvent,
  forgetAuthenticatedSession,
  rememberAuthenticatedSession,
  signInDestination,
} from '@/components/startup/auth-session-navigation';
import { clearNavigation } from '@/components/startup/navigation-recovery';
import { routeSession } from '@/lib/route-session';
import { getInstalledAppsOptions, loginMutation, verifyTotpMutation } from '@/api-client/@tanstack/react-query.gen';
import { preloadAppLogos } from '@/components/app-logo/app-logo';
import { rememberArrival, rememberCoverPerson } from '@/modules/themes/session/session-cover';
import { useLook } from '@/modules/themes/active-look';
import { primeSound } from '@/modules/interface-theme/sound-permission';
import { readCachedDesktopPreferences } from '@/desktop/preferences';
import { homeApps } from '@/desktop/workspace-apps';
import { isTailscaleAddress } from '@/desktop/platform-access';
import { useUserContext } from '@/context/user-context';
import type { TranslatableError } from '@/types/error.types';
import type { SignInLock } from '@runtipi/common/schemas/signed-in';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import toast from 'react-hot-toast';
import { useTranslation } from 'react-i18next';
import { Navigate, redirect, useLocation, useNavigate, useSearchParams } from 'react-router';
import { LoginForm } from '../components/login-form';
import { LockedStage, LockScreen } from '../components/lock-screen';
import { TotpForm } from '../components/totp-form/totp-form';
import { AuthBack, type AuthProblem, AuthStages, type AuthStage } from '../components/auth-stages';
import { IconFingerprint } from '@tabler/icons-react';
import { readChoiceEarly } from '@/modules/themes/theme-choice';
import ResetPasswordPage from './reset-password-page';
import {
  browserPasskeyReason,
  passkeyAvailabilityOptions,
  signInWithPasskey,
  passkeyErrorMessage,
  warmPasskeyClient,
  cancelPasskeyCeremony,
} from '../passkeys/passkey-api';
import { isSafeRedirect } from '../safe-redirect';
import { readLock, useLock } from '../use-lock';
import { usePause } from '../use-pause';

const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

const createForwardAuthSession = async (redirectUrl: string) => {
  const response = await dashboardFetch('/api/auth/forward-auth', {
    body: JSON.stringify({ redirectUrl }),
    headers: { 'Content-Type': 'application/json' },
    method: 'POST',
  });

  if (!response.ok) {
    throw new Error('Unable to create forward-auth session');
  }

  const body = (await response.json()) as { redirectUrl?: string };
  if (!body.redirectUrl) {
    throw new Error('Unable to create forward-auth redirect');
  }

  return body.redirectUrl;
};

export async function clientLoader({ request }: { request: Request }) {
  const [user, lock] = await Promise.all([routeSession(request), readLock(request.signal)]);

  if (!user.data?.isConfigured) {
    return redirect('/register');
  }

  if (user.data?.isLoggedIn) {
    const redirectUrl = new URL(window.location.href).searchParams.get('redirect_url');
    if (redirectUrl && isSafeRedirect(redirectUrl)) {
      return { lock };
    }

    return redirect(
      signInDestination(new URL(window.location.href).searchParams.get('return_to'), window.history.state?.usr, currentAuthenticatedSessionId()),
    );
  }
  return { lock };
}

export default ({ loaderData }: { loaderData?: { lock?: SignInLock } }) => {
  const { isLoggedIn, isConfigured, refreshUserContext, setUserContext } = useUserContext();
  const queryClient = useQueryClient();
  const boot = useSignInBoot();
  const [totpSessionId, setTotpSessionId] = useState<string | null>(null);
  const [passkeyPending, setPasskeyPending] = useState(false);
  const theme = useLook()?.theme;
  const sounds = theme?.sounds;
  const { lock, check: checkLock } = useLock(loaderData?.lock);
  useEffect(() => (sounds ? primeSound(sounds['session.startup']) : undefined), [sounds]);
  const [authError, setAuthError] = useState<(AuthProblem & { stage: AuthStage }) | null>(null);
  const pause = usePause();
  const passkeyActive = useRef(false);
  const passkeyAttempt = useRef(0);
  const challenge = useRef<string | null>(null);
  const lastChallenge = useRef<string | null>(null);
  const signInHandoff = useRef(false);
  const [browserReason] = useState(browserPasskeyReason);
  const passkeyAvailability = useQuery({ ...passkeyAvailabilityOptions(), enabled: !browserReason });
  useEffect(
    () => () => {
      if (passkeyActive.current) cancelPasskeyCeremony();
    },
    [],
  );

  const [searchParams] = useSearchParams();
  const redirect_url = searchParams.get('redirect_url');
  const { pathname, state: navigationState } = useLocation();
  const returnTo = signInDestination(searchParams.get('return_to'), navigationState, currentAuthenticatedSessionId());
  const app = searchParams.get('app');

  const { t } = useTranslation();
  const navigate = useNavigate();

  const loginType = capitalize(app ?? '') || t('AUTH_LOGIN_TYPE_ACCOUNT');

  useEffect(() => {
    if (boot.signingIn || signInHandoff.current || !isLoggedIn || !redirect_url || !isSafeRedirect(redirect_url)) {
      return;
    }

    let cancelled = false;

    createForwardAuthSession(redirect_url)
      .then((authRedirectUrl) => {
        if (!cancelled) {
          window.location.href = authRedirectUrl;
        }
      })
      .catch(() => {
        if (!cancelled) {
          navigate('/dashboard');
        }
      });

    return () => {
      cancelled = true;
    };
  }, [boot.signingIn, isLoggedIn, navigate, redirect_url]);

  const completeSignIn = async (redirectUrl?: string) => {
    if (!boot.isActive()) return;
    readChoiceEarly('mine');
    signInHandoff.current = true;
    try {
      forgetAuthenticatedSession(window.sessionStorage);
      rememberAuthenticatedSession(window.sessionStorage);
      if (returnTo === '/dashboard') clearNavigation(window.sessionStorage);
    } catch {
      /* Storage is optional. */
    }
    if (returnTo === '/dashboard') window.dispatchEvent(new Event(endDesktopSessionEvent));
    // A fresh router load picks up the verified tailnet session before the
    // first workspace query. Never discard a memory-only credential or an
    // app's forward-auth exchange.
    if (!redirect_url && isTailscaleAddress(window.location.hostname) && canRestoreDashboardSession()) {
      rememberArrival({ reason: 'logon' });
      window.location.replace(returnTo);
      return;
    }
    if (returnTo === '/dashboard' && !redirect_url) {
      const { pinnedApps, showAllApps } = readCachedDesktopPreferences().workspace;
      void queryClient
        .fetchQuery({ ...getInstalledAppsOptions(), staleTime: 15000 })
        .then(({ installed }) => {
          const launchers = homeApps(
            installed.filter(({ info }) => info.available),
            pinnedApps,
            showAllApps,
          );
          preloadAppLogos(launchers.map(({ info }) => info.urn));
        })
        .catch(() => undefined);
    }
    const firstSetup = await firstSetupAfterSignIn();
    if (!boot.isActive()) return;
    boot.begin(firstSetup);
    await boot.finish();
    if (!boot.isActive()) return;
    setUserContext({ isLoggedIn: true });
    void refreshUserContext();
    if (redirect_url && isSafeRedirect(redirect_url)) {
      try {
        window.location.href = redirectUrl ?? (await createForwardAuthSession(redirect_url));
      } catch {
        void navigate('/dashboard', { replace: true });
      }
    } else void navigate(returnTo, { replace: true });
  };
  const failedSignIn = async (error: TranslatableError, stage: AuthStage) => {
    if (!boot.isActive()) return;
    await boot.finish(true);
    if (!boot.isActive()) return;
    if (error.message === 'AUTH_ERROR_SIGN_IN_PAUSED') return pause.begin(Number(error.intlParams?.seconds) || 60);
    if ((error.message === 'AUTH_ERROR_DEVICE_LOCKED' || error.message === 'AUTH_ERROR_LOCKDOWN') && (await checkLock())) return;
    const message = stage === 'credentials' && error.message === 'AUTH_ERROR_USER_NOT_FOUND' ? 'AUTH_ERROR_INVALID_CREDENTIALS' : error.message;
    setAuthError({ stage, message: t(message, error.intlParams) });
  };
  const beginSignIn = () => {
    toast.dismiss('orbis-sign-in-error');
    setAuthError(null);
  };
  const acceptSignIn = async (data: { success: boolean; totpSessionId?: string; redirectUrl?: string }) => {
    if (!boot.isActive()) return;
    if (!data.success) throw new Error('Sign-in was not verified.');
    if (data.totpSessionId) {
      challenge.current = data.totpSessionId;
      lastChallenge.current = data.totpSessionId;
      setTotpSessionId(data.totpSessionId);
    } else await completeSignIn(data.redirectUrl);
  };
  const beginPasskey = async () => {
    if (passkeyActive.current || passkeyPending || !passkeyAvailability.data?.available || browserReason) return;
    passkeyActive.current = true;
    const attempt = ++passkeyAttempt.current;
    setPasskeyPending(true);
    rememberCoverPerson({ user: undefined });
    beginSignIn();
    const active = () => boot.isActive() && passkeyActive.current && passkeyAttempt.current === attempt;
    try {
      const data = await signInWithPasskey(active, redirect_url ?? undefined);
      if (active()) await acceptSignIn(data);
    } catch (error) {
      if (active()) {
        await boot.finish(true);
        if (!(await checkLock()) && active()) setAuthError({ stage: 'credentials', message: passkeyErrorMessage(error) });
      }
    } finally {
      if (passkeyAttempt.current === attempt) {
        passkeyActive.current = false;
        if (boot.isActive()) setPasskeyPending(false);
      }
    }
  };
  const login = useMutation({
    ...loginMutation(),
    meta: { invalidates: false },
    onMutate: beginSignIn,
    onSuccess: acceptSignIn,
    onError: (error) => failedSignIn(error, 'credentials'),
  });
  const verifyTotp = useMutation({
    ...verifyTotpMutation(),
    meta: { invalidates: false },
    onMutate: beginSignIn,
    onError: async (error, variables) => {
      if (challenge.current === variables.body.totpSessionId) await failedSignIn(error, 'authenticator');
    },
    onSuccess: async (data, variables) => {
      if (challenge.current === variables.body.totpSessionId) await completeSignIn(data.redirectUrl);
    },
  });

  if (isLoggedIn && !boot.signingIn && !signInHandoff.current) {
    if (redirect_url && isSafeRedirect(redirect_url)) {
      return null;
    }
    return <Navigate to={returnTo} replace />;
  }

  if (!isConfigured) {
    return <Navigate to="/register" />;
  }

  const backToSignIn = () => {
    challenge.current = null;
    setTotpSessionId(null);
    setAuthError(null);
    verifyTotp.reset();
    ++passkeyAttempt.current;
    passkeyActive.current = false;
    cancelPasskeyCeremony();
    setPasskeyPending(false);
  };
  const stage: AuthStage = lock.lock
    ? 'locked'
    : pathname === '/reset-password'
      ? 'recovery'
      : totpSessionId
        ? 'authenticator'
        : passkeyPending
          ? 'passkey'
          : 'credentials';
  const problemAt = (at: AuthStage): AuthProblem | undefined =>
    pause.left ? { message: t('AUTH_ERROR_SIGN_IN_PAUSED'), wait: pause.left } : authError?.stage === at ? authError : undefined;
  const authenticator = lastChallenge.current ? (
    <TotpForm
      key={lastChallenge.current}
      loading={verifyTotp.isPending}
      problem={problemAt('authenticator')}
      onEdit={() => setAuthError(null)}
      onBack={backToSignIn}
      onSubmit={(totpCode) => {
        if (totpSessionId) verifyTotp.mutate({ body: { redirectUrl: redirect_url ?? undefined, totpCode, totpSessionId } });
      }}
    />
  ) : null;
  const credentials = (
    <LoginForm
      key={lock.lock}
      onSubmit={(values) => {
        rememberCoverPerson({ user: values.username.trim() });
        login.mutate({ body: { password: values.password, redirectUrl: redirect_url ?? undefined, username: values.username.trim() } });
      }}
      loading={login.isPending || passkeyPending}
      problem={problemAt('credentials')}
      onEdit={() => setAuthError(null)}
      loginType={loginType}
      onPasskey={() => void beginPasskey()}
      warmPasskey={warmPasskeyClient}
      passkeyAvailable={Boolean(!browserReason && passkeyAvailability.data?.available)}
      passkeyReason={
        browserReason ??
        passkeyAvailability.data?.reason ??
        (passkeyAvailability.isError ? 'Passkey sign-in is unavailable. You can still use your password.' : undefined)
      }
    />
  );
  return (
    <>
      {theme ? null : <LockScreen lock={lock} />}
      <AuthStages stage={stage}>
        {{
          credentials,
          authenticator,
          recovery: <ResetPasswordPage />,
          locked: <LockedStage lock={lock} />,
          passkey: (
            <div className="desktop-auth-passkey" aria-busy={passkeyPending}>
              <div className="desktop-auth-passkey-symbol">
                <IconFingerprint size={36} aria-hidden="true" />
              </div>
              <h2 part="login.title" className="desktop-auth-heading" data-auth-focus="" tabIndex={-1}>
                Use your passkey
              </h2>
              <p part="login.text">Continue in your device’s passkey prompt. You can use your fingerprint, face or device PIN.</p>
              <AuthBack onBack={backToSignIn} />
            </div>
          ),
        }}
      </AuthStages>
    </>
  );
};
