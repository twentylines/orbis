import { routeSession } from '@/lib/route-session';
import { registerMutation } from '@/api-client/@tanstack/react-query.gen';
import { useStartupSession } from '@/components/startup/startup-boundary';
import { useUserContext } from '@/context/user-context';
import { prefersReducedMotion } from '@/desktop/motion-setting';
import type { TranslatableError } from '@/types/error.types';
import { useMutation } from '@tanstack/react-query';
import { useCallback, useEffect, useRef } from 'react';
import toast from 'react-hot-toast';
import { useTranslation } from 'react-i18next';
import { Navigate, redirect } from 'react-router';
import { RegisterForm } from '../components/register-form';

export async function clientLoader({ request }: { request: Request }) {
  const user = await routeSession(request);

  if (user.data?.isConfigured) {
    return redirect('/login');
  }

  if (user.data?.isLoggedIn) {
    return redirect('/dashboard');
  }
}

function contractRegistration() {
  const card = document.querySelector<HTMLElement>('.desktop-auth-setup .desktop-auth-container');
  if (!card?.animate || prefersReducedMotion() || document.documentElement.dataset.orbisEffects === 'low') return;
  const { x, y, width, height } = card.getBoundingClientRect();
  if (!width || !height) return;
  const center = `translate(${(innerWidth - width) / 2 - x}px, ${(innerHeight - height) / 2 - y}px)`;
  return card.animate(
    [
      { transform: 'none', opacity: 1, easing: 'cubic-bezier(.55, 0, .32, 1)' },
      { transform: `${center} scale(${8 / width}, ${8 / height})`, opacity: 1, offset: 0.85 },
      { transform: `${center} scale(0)`, opacity: 0 },
    ],
    { duration: 420, fill: 'forwards' },
  );
}

export default function RegisterPage() {
  const { t } = useTranslation();
  const session = useStartupSession();
  const pending = useRef<{ exit?: Animation; ready: Promise<void> } | null>(null);
  const { isConfigured, isLoggedIn, refreshUserContext, setUserContext } = useUserContext();
  const release = useCallback(() => {
    if (!pending.current) return;
    pending.current.exit?.cancel();
    pending.current = null;
    void session.finish();
  }, [session]);
  useEffect(() => release, [release]);

  const register = useMutation({
    ...registerMutation(),
    // Refresh the session once, after the contraction. A global refetch can redirect mid-animation.
    meta: { invalidates: false },
    onSuccess: async () => {
      await pending.current?.ready;
      if (!pending.current) return;
      setUserContext({ isLoggedIn: true });
      void refreshUserContext();
    },
    onError: (e: TranslatableError) => {
      release();
      toast.error(t(e.message, e.intlParams));
    },
  });

  if (isLoggedIn) {
    return <Navigate to="/dashboard" replace />;
  }

  if (isConfigured) {
    return <Navigate to="/login" />;
  }

  return (
    <RegisterForm
      onSubmit={(values) => {
        if (pending.current) return;
        const exit = contractRegistration();
        // Start the request immediately. Only the visual handoff waits for the card.
        const ready = Promise.resolve(exit?.finished)
          .catch(() => undefined)
          .then(() => {
            if (pending.current?.ready === ready) session.begin('creating-account');
          });
        pending.current = { exit, ready };
        register.mutate({ body: { password: values.password, username: values.username.trim() } });
      }}
      loading={register.isPending}
    />
  );
}
