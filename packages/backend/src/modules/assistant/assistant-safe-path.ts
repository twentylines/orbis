import { ToolError } from '../agent-access/agent-input';
const denied =
  /^(?:\.env(?:[.-].*)?|app\.env(?:[.-].*)?|.*\.(?:key|p12|pfx|pem|kdbx|sock|jks)|id_(?:rsa|ed25519|ecdsa|dsa).*|\.ssh|\.aws|\.gnupg|\.docker|\.kube|\.netrc|\.npmrc|\.git-credentials|\.config|\.local|\.codex|\.claude|shadow-?|gshadow-?|authorized_keys|credentials(?:\..*)?|secrets?|private[-_]?key.*|.*backup[-_]?key.*|orbis(?:[-_.].*)?\.(?:db|sqlite3?)(?:-.*)?|agent-keys\.json|assistant\.json|\.orbis-private|docker\.sock|host\.sock)$/i;
export const safeName = (name: string) =>
  !!name && !['.', '..'].includes(name) && !/[\\/:\p{Cc}\p{Cf}]/u.test(name) && !denied.test(name) && Buffer.byteLength(name) <= 255;
export const unsafePath = () => new ToolError('Choose an ordinary file or folder without links or protected names.');
export function segments(file: string) {
  const parts = file ? file.split('/') : [];
  if (file.length > 4096 || parts.length > 48 || !parts.every(safeName)) throw unsafePath();
  return parts;
}
export const privateKey = /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|PuTTY-User-Key-File-|AGE-SECRET-KEY-/;
