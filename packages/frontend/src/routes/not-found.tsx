import { Link } from 'react-router';
import { FallbackSurface } from '@/components/error/error-page';

export default function NotFoundPage() {
  return (
    <FallbackSurface title="Page not found" text="Check the address or return to the workspace.">
      <Link part="button" to="/dashboard" className="btn btn-primary">
        Open workspace
      </Link>
    </FallbackSurface>
  );
}
