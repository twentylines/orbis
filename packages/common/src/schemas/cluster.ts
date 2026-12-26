export type ClusterArrangement = 'main' | 'equal';
export type AssistantFrom = 'nobody' | 'ask' | 'all';
export type ClusterRevision = { counter: number; author: string };
export type ClusterGroup = ClusterRevision & { arrangement: ClusterArrangement; mainId: string };
export type ClusterChange = {
  arrangement: ClusterArrangement;
  mainId?: string;
  replaceLostMain?: string;
};
export type ClusterAddress = { url: string };
export type ClusterAssistantAccess = { assistantFrom: AssistantFrom };
export type ClusterServer = {
  id: string;
  name: string;
  role: 'admin' | 'member';
  local: boolean;
  url: string;
  pairing?: string;
  certificateSha256?: string;
  assistantFrom?: AssistantFrom;
};
export type ClusterDescription = {
  id: string;
  localId: string;
  name: string;
  role: 'standalone' | 'admin' | 'member';
  arrangement: ClusterArrangement;
  mainId: string | null;
  address?: string;
  admin?: { id: string; name: string; pairing: string; apps?: boolean; assistantFrom: AssistantFrom };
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
};
export type ClusterPairingRequests = { version: 2; incoming: ClusterPairingRequest[]; outgoing: ClusterPairingRequest[] };
