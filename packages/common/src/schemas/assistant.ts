import type { LookChange } from './look-change.js';
import type { AnswerView } from './theme/answer-view.js';

export type AssistantMode = 'ask' | 'auto' | 'full' | 'unattended';
/** An action waits for the person, and only Orbis itself changes its state. */
export type AssistantActionState = 'waiting' | 'running' | 'done' | 'failed' | 'declined' | 'expired' | 'unsure';
export type AssistantApproval = {
  tool: string;
  target: { kind: 'app' | 'theme' | 'widget' | 'file' | 'server' | 'link' | 'store' | 'drive'; id: string; name: string };
  /** `drawn` changes are in the picture that `look` gives, `names` stay folded and only Orbis itself sets `setup`. */
  changes: { label: string; before: string | null; after: string; drawn?: true; names?: string[]; setup?: true }[];
  access: { network: string[]; folders: string[]; addresses: string[]; complete: boolean; privileged?: true };
  effects: { restart: boolean; downtime: boolean; dataLoss: boolean; irreversible: boolean; disconnect: boolean; warnings: string[] };
  revision: string;
  /** Before and after of a change that can be seen on the desktop. */
  look?: LookChange;
};
export type AssistantAction = {
  server?: { id: string; name: string };
  approval?: AssistantApproval;
  reviewing?: boolean;
  rootCommand?: boolean;
  appearance?: { digest: string; replace?: string };
  progress?: { id: string; status: string; phase?: string };

  type: 'action';
  id: string;
  title: string;
  /** What it is about, by name. The address belongs to an app of Orbis, which has a picture. */
  subject?: { name: string; app?: string };
  details: { label: string; value: string; names?: string[] }[];
  destructive: boolean;
  /** Auto would not do this alone. */
  isSerious?: boolean;
  state: AssistantActionState;
  at: number;
  /** What Orbis answered, in the words of its tool. */
  result?: string;
  /** Milliseconds from its start to its end. */
  took?: number;
  /** It only started and goes on as a task. */
  isTask?: boolean;
  /** The exact command, request or file, as it will be sent. Secrets are only named in it. */
  code?: string;
  /** Nobody was asked, because the mode of the conversation allows it. */
  isAutomatic?: boolean;
  /** Similar actions that `always` would allow for the rest of this conversation, in words. Missing where that is not offered. */
  similar?: string;
};
/** One value only the person has. A secret never comes back: not to the browser, the AI, the conversation or a log. */
export type AssistantField = { name: string; label: string; isSecret: boolean; isOptional?: boolean; placeholder?: string };
/** A question of the assistant that is answered in the conversation. */
export type AssistantRequest = {
  type: 'request';
  id: string;
  title: string;
  reason?: string;
  /** Which app the values are for. */
  subject?: { name: string; app?: string };
  fields?: AssistantField[];
  options?: { id: string; label: string; description?: string }[];
  isMultiple?: boolean;
  state: 'waiting' | 'answered' | 'declined' | 'expired';
  /** What was answered, in words, without secrets. */
  answer?: string;
  at: number;
};
/** The plan of a longer job. A conversation has at most one per answer, and it changes in place. */
export type AssistantSteps = { type: 'steps'; steps: { text: string; state: 'open' | 'doing' | 'done' | 'failed' }[] };
/** Something the assistant made that does nothing until the person approves it where such things are approved. */
export type AssistantDraft = { type: 'draft'; kind: 'widget' | 'theme'; id: string; name: string; digest: string; at: number };
export const assistantPages = [
  'passkeys',
  'two-factor',
  'account',
  'integrations',
  'backups',
  'memory-lane',
  'pairing',
  'network',
  'themes',
] as const;
export type AssistantPage = (typeof assistantPages)[number] | { app: string };
/** Something the assistant looked at. `read` is what it got, shortened. */
export type AssistantLook = {
  pageRequest?: { id: string; page: AssistantPage };
  type: 'tool';
  title: string;
  tool?: string;
  subject?: { name: string; app?: string };
  server?: { id: string; name: string };
  read?: string;
  took?: number;
};
/** The earlier part of the conversation was replaced by a summary for the AI. The person still sees everything. */
export type AssistantCompaction = {
  type: 'compaction';
  state: 'running' | 'done' | 'failed';
  /** Orbis or the AI tool did it because the space ran out. Otherwise the person asked for it. */
  isAutomatic: boolean;
  /** Tokens in use before and after, where they are known. */
  before?: number;
  after?: number;
  /** What the AI still knows, so that the person can check it. */
  summary?: string;
  problem?: string;
  at: number;
};
/** Something the assistant drew for this answer, in the blocks of widgets. The active theme paints it, and it runs no code. */
export type AssistantView = {
  type: 'view';
  id: string;
  title: string;
  view: AnswerView;
  at: number;
  /** Its kind is known and its numbers are still being read. It takes its room already. */
  isPending?: true;
};
export type AssistantFile = { id: string; name: string; size: number; kind: 'image' | 'text' | 'document' | 'archive' | 'other' };
/** Something the person gave along with a question. */
export type AssistantUpload = AssistantFile & { type: 'upload' };
/** Something the assistant made for the person to save. It changes in place while it is being made. */
export type AssistantDownload = AssistantFile & {
  type: 'download';
  state: 'making' | 'ready' | 'failed' | 'gone';
  /** How many files an archive holds. */
  files?: number;
  /** 0 to 1, where the size is known before. */
  progress?: number;
  /** Where it comes from, by name. */
  subject?: { name: string; app?: string };
  server?: { id: string; name: string };
  problem?: string;
  at: number;
};
export const assistantUploads = { most: 10, bytes: 100 * 1024 * 1024 } as const;
export type AssistantPart =
  | { type: 'text'; text: string }
  | AssistantLook
  | AssistantAction
  | AssistantDraft
  | AssistantRequest
  | AssistantSteps
  | AssistantCompaction
  | AssistantView
  | AssistantUpload
  | AssistantDownload;
/** How full the memory of the model is, in tokens. `isEstimate` as long as the AI tool has not said it itself. */
export type AssistantContext = { used: number; size: number; compactsAt: number; isEstimate?: boolean };
/** Written while an answer was still running. It is sent by itself when that answer ends. */
export type AssistantQueued = { id: string; text: string; at: number; files?: AssistantFile[] };
export type AssistantMessage = {
  id: string;
  role: 'person' | 'assistant';
  at: number;
  parts: AssistantPart[];
  /** What is being read right now, until its result is one of the parts. */
  now?: Pick<AssistantLook, 'title' | 'tool' | 'subject'>;
  /** Only for answers. */
  state?: 'running' | 'done' | 'stopped' | 'failed';
  problem?: string;
};
/** A faster way to answer that the plan of this account offers, in the words of its company. */
export type AssistantSpeed = { id: string; name: string; about: string };
export type AssistantModel = { id: string; name: string; efforts: string[]; speeds?: AssistantSpeed[]; contextWindow?: number };
export type AssistantChoice = { program: string; model: string; effort: string; speed?: string };
export type AssistantFavourite = Pick<AssistantChoice, 'program' | 'model'>;
export type AssistantConversationSummary = { id: string; title: string; updatedAt: number };
export type AssistantConversation = AssistantConversationSummary & {
  choice?: AssistantChoice;
  mode?: AssistantMode;
  context?: AssistantContext;
  queued?: AssistantQueued[];
  steerable?: boolean;
  createdAt: number;
  messages: AssistantMessage[];
};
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
/** What is left of one limit of a plan, in percent. With `model`, only that model counts against it. */
export type AssistantLimit = { minutes: number; left: number; resetsAt: number; model?: string };
export type AssistantStatus = {
  enabled: boolean;
  /** The one that was used last, if it is still ready. */
  program: string | null;
  programs: AssistantProgram[];
  unavailable?: string;
  choice?: AssistantChoice;
  /** What a new conversation starts with. Without it, that is what was chosen last. */
  preferred?: AssistantChoice;
  /** The mode for a new conversation. */
  mode?: AssistantMode;
  /** The person accepted what full access means. Without it `full` is refused. */
  allowsFull?: boolean;
  allowsRoot?: boolean;
  allowsUnattended?: boolean;
  favourites?: AssistantFavourite[];
};
/** Where an error came from, when somebody hands it to the assistant with one press. */
export type AssistantReport = { action: string; app?: string; taskId?: string; page?: string };
export type AssistantLive = {
  steerable?: boolean;
  messages?: AssistantMessage[];
  running: boolean;
  message: AssistantMessage | null;
  context?: AssistantContext;
  queued?: AssistantQueued[];
};
