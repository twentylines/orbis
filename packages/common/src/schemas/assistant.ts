/** An action waits for the person, and only Orbis itself changes its state. */
export type AssistantActionState = 'waiting' | 'running' | 'done' | 'failed' | 'declined' | 'expired' | 'unsure';
export type AssistantApproval = {
  tool: string;
  target: { kind: 'app' | 'theme' | 'widget' | 'file' | 'server' | 'link' | 'store' | 'drive'; id: string; name: string };
  changes: { label: string; before: string | null; after: string }[];
  access: { network: string[]; folders: string[]; addresses: string[]; complete: boolean };
  effects: { restart: boolean; downtime: boolean; dataLoss: boolean; irreversible: boolean; disconnect: boolean; warnings: string[] };
  revision: string;
};
export type AssistantAction = {
  approval?: AssistantApproval;
  reviewing?: boolean;
  appearance?: { digest: string; replace?: string };
  progress?: { id: string; status: string; phase?: string };

  type: 'action';
  id: string;
  title: string;
  /** What it is about, by name. The address belongs to an app of Orbis, which has a picture. */
  subject?: { name: string; app?: string };
  details: { label: string; value: string }[];
  destructive: boolean;
  state: AssistantActionState;
  at: number;
  /** What Orbis answered, in the words of its tool. */
  result?: string;
  /** It only started and goes on as a task. */
  isTask?: boolean;
};
/** Something the assistant made that does nothing until the person approves it where such things are approved. */
export type AssistantDraft = { type: 'draft'; kind: 'widget' | 'theme'; id: string; name: string; digest: string; at: number };
/** Something the assistant looked at. `read` is what it got, shortened. */
export type AssistantLook = { type: 'tool'; title: string; tool?: string; subject?: { name: string; app?: string }; read?: string };
export type AssistantPart = { type: 'text'; text: string } | AssistantLook | AssistantAction | AssistantDraft;
export type AssistantMessage = {
  id: string;
  role: 'person' | 'assistant';
  at: number;
  parts: AssistantPart[];
  /** Only for answers. */
  state?: 'running' | 'done' | 'stopped' | 'failed';
  problem?: string;
};
export type AssistantModel = { id: string; name: string; efforts: string[] };
export type AssistantChoice = { program: string; model: string; effort: string };
export type AssistantFavourite = Pick<AssistantChoice, 'program' | 'model'>;
export type AssistantConversationSummary = { id: string; title: string; updatedAt: number };
export type AssistantConversation = AssistantConversationSummary & { choice?: AssistantChoice; createdAt: number; messages: AssistantMessage[] };
export type AssistantProgram = {
  id: string;
  name: string;
  company: string;
  account?: string;
  managed?: boolean;
  /** The subscription that answers count against, in the words of its company. */
  plan?: string;
  models?: AssistantModel[];
  refreshing?: boolean;
  /** Found is there, but nobody has chosen it, so it gets nothing. */
  state: 'ready' | 'found' | 'signed-out' | 'missing' | 'blocked';
  chosen: boolean;
  hint: string;
};
export type AssistantStatus = {
  enabled: boolean;
  /** The one that was used last, if it is still ready. */
  program: string | null;
  programs: AssistantProgram[];
  unavailable?: string;
  choice?: AssistantChoice;
  favourites?: AssistantFavourite[];
};
export type AssistantLive = { running: boolean; message: AssistantMessage | null };
