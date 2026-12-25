import { useSearchParams } from 'react-router';
import { AuthBack } from '../components/auth-stages';

export default function ResetPasswordPage() {
  const [search] = useSearchParams();
  const query = search.toString();
  return (
    <div className="desktop-auth-recovery">
      <h2 part="login.title" className="desktop-auth-heading" data-auth-focus="" tabIndex={-1}>
        Reset your password
      </h2>
      <p part="login.text" className="desktop-auth-help">
        A server administrator can run this command on the Docker host to reset the Orbis operator password.
      </p>
      <pre part="code" className="desktop-auth-recovery-command">
        <code>orbis reset-password</code>
      </pre>
      <AuthBack to={`/login${query ? `?${query}` : ''}`} />
    </div>
  );
}
