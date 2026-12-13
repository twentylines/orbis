import { Navigate } from 'react-router';

export default function TimeMachinePage() {
  return <Navigate to="/settings?tab=backups" replace />;
}
