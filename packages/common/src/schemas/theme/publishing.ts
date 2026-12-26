export type ThemeSubmission = { download: string; submit: string; digest: string; at: number };
export type ThemeIssue = { url: string; status: 'waiting' | 'ready' | 'needs-changes' | 'closed' };
export type ThemeDelivery = { submission?: ThemeSubmission; issue?: ThemeIssue; problem?: string };
export type ThemeSent = { action: 'publish' | 'withdraw'; id: string; versions: string[] } & ThemeDelivery;
export type ThemePublishingTarget = { github: boolean };
export type ThemeGithubState = { available: boolean; login: string | null; problem: string | null };
export type ThemeGithubCode = { code: string; address: string; expiresAt: number; interval: number };
export type ThemeGithubPoll = ThemeGithubState & { waiting: boolean; interval: number };
