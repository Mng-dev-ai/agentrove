import { Navigate } from 'react-router-dom';
import { useEffect, type ReactElement } from 'react';
import { Layout } from '@/components/layout/Layout/Layout';
import { LoadingScreen } from '@/components/ui/LoadingScreen/LoadingScreen';
import { startupMark } from '@/utils/startupMark';

let routeCommitted = false;

interface AuthRouteProps {
  isAuthenticated: boolean;
  requireAuth: boolean;
  showLoading?: boolean;
  children: ReactElement;
}

export function AuthRoute({ isAuthenticated, requireAuth, showLoading, children }: AuthRouteProps) {
  const showsContent = requireAuth ? isAuthenticated && !showLoading : !isAuthenticated;

  useEffect(() => {
    if (!showsContent || routeCommitted) return;
    routeCommitted = true;
    startupMark(`fe_route_committed ${window.location.pathname}`);
  }, [showsContent]);

  if (requireAuth && showLoading) {
    return <LoadingScreen />;
  }

  if (requireAuth && !isAuthenticated) {
    return <Navigate to="/login" replace />;
  }

  if (!requireAuth && isAuthenticated) {
    return <Navigate to="/" replace />;
  }

  return requireAuth ? <Layout>{children}</Layout> : children;
}
