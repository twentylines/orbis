import { rememberLogout } from '@/desktop/session-motion';
import { Suspense, useEffect } from 'react';
import { Outlet, useLocation } from 'react-router';
import { AuthLayout } from '../layouts/auth/layout';

export default function UnauthenticatedRoute() {
  const { pathname } = useLocation();
  useEffect(() => rememberLogout(false), []);
  if (pathname === '/register') return <Outlet />;
  return (
    <Suspense fallback={<AuthLayout />}>
      <AuthLayout>
        <Outlet />
      </AuthLayout>
    </Suspense>
  );
}
