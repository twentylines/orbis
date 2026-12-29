import { useEffect } from 'react';
import { Navigate, redirect } from 'react-router';
import { changeSetup } from '@/components/setup/setup-session';
import { useUserContext } from '@/context/user-context';
import { routeSession } from '@/lib/route-session';

export async function clientLoader({ request }: { request: Request }) {
  const user = await routeSession(request);

  if (user.data?.isConfigured) {
    return redirect('/login');
  }

  if (user.data?.isLoggedIn) {
    return redirect('/dashboard');
  }
}

/** The setup draws itself over every page. This one only says that the first account is still missing. */
export default function RegisterPage() {
  const { isConfigured, isLoggedIn } = useUserContext();
  const missing = !isConfigured && !isLoggedIn;
  useEffect(() => {
    if (!missing) return;
    changeSetup({ register: true });
    return () => changeSetup({ register: false });
  }, [missing]);

  if (isLoggedIn) {
    return <Navigate to="/dashboard" replace />;
  }
  return isConfigured ? <Navigate to="/login" /> : null;
}
