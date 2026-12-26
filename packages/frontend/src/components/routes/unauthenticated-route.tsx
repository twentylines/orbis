import { rememberLogout } from '@/desktop/session-motion';
import { Suspense, useEffect } from 'react';
import { Outlet, useLocation } from 'react-router';
import { AuthLayout } from '../layouts/auth/layout';

export default function UnauthenticatedRoute() {
  const { pathname } = useLocation();
  const setup = pathname === '/register';
  useEffect(() => rememberLogout(false), []);
  return (
    <Suspense fallback={<AuthLayout setup={setup} />}>
      <AuthLayout setup={setup}>
        <Outlet />
      </AuthLayout>
    </Suspense>
  );
}
