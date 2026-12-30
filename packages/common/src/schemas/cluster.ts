import { type } from 'arktype';

export type ClusterArrangement = 'main' | 'equal';
export type AssistantFrom = 'nobody' | 'ask' | 'all';
export type ClusterRevision = { counter: number; author: string };
export type ClusterGroup = ClusterRevision & { arrangement: ClusterArrangement; mainId: string };
export type ClusterChange = {
  arrangement: ClusterArrangement;
  mainId?: string;
  replaceLostMain?: string;
};
/** What equal servers have in common, unless one of them keeps its own. */
export const sharedSettings = ['customisation', 'theme', 'orbis-updates', 'app-updates', 'schedules'] as const;
export type SharedSetting = (typeof sharedSettings)[number];
export type ClusterAssistantAccess = { assistantFrom: AssistantFrom };
export const serverPictures = [
  'server',
  'tower',
  'mini',
  'nas',
  'laptop',
  'desktop',
  'board',
  'router',
  'console',
  'phone',
  'cloud',
  'home',
] as const;
export const serverColours = ['slate', 'blue', 'teal', 'green', 'amber', 'orange', 'rose', 'violet'] as const;
export const serverLookSchema = type({
  '+': 'reject',
  kind: "'device'",
  device: type.enumerated(...serverPictures),
  colour: type.enumerated(...serverColours),
})
  .or({ '+': 'reject', kind: "'system'", system: 'string <= 40' })
  .or({ '+': 'reject', kind: "'picture'", 'picture?': 'string <= 64' });
export type ServerLook = typeof serverLookSchema.infer;
export type ServerPicture = (typeof serverPictures)[number];
export type ServerColour = (typeof serverColours)[number];
export type ClusterServer = {
  id: string;
  name: string;
  role: 'admin' | 'member';
  local: boolean;
  url: string;
  pairing?: string;
  certificateSha256?: string;
  assistantFrom?: AssistantFrom;
  /** The picture somebody chose for it. */
  look?: ServerLook;
};
export type ClusterDescription = {
  id: string;
  localId: string;
  name: string;
  role: 'standalone' | 'admin' | 'member';
  arrangement: ClusterArrangement;
  mainId: string | null;
  /** What this server keeps for itself among equal ones. */
  separate?: SharedSetting[];
  address?: string;
  admin?: { id: string; name: string; pairing: string; apps?: boolean; assistantFrom: AssistantFrom; look?: ServerLook };
  servers: ClusterServer[];
};
export type AssistantServer = Pick<ClusterServer, 'id' | 'name' | 'role'> & {
  online: boolean;
  version: string | null;
  assistantFrom: AssistantFrom;
};

export type ClusterPairingRequest = {
  id: string;
  url: string;
  name: string;
  clusterName: string;
  digits: string;
  expiresAt: number;
  status: 'awaiting-approval' | 'approved' | 'complete' | 'cancelled' | 'rejected' | 'expired' | 'failed';
  message: string;
  /** Tailscale proved which server this is, so its own password is enough and nobody compares digits. */
  ask?: 'password' | 'code';
};
/** An Orbis server in the own Tailscale network that belongs to no cluster yet. */
export type ClusterTailnetServer = { id: string; name: string; url: string; lan?: string };
export type ClusterPairingRequests = { version: 2; incoming: ClusterPairingRequest[]; outgoing: ClusterPairingRequest[] };
