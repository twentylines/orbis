export type ThemeSubmission = { download: string; submit: string; digest: string; at: number };
export type ThemeDelivery = { submission?: ThemeSubmission };
export type ThemeSent = { action: 'publish' | 'withdraw'; id: string; versions: string[] } & ThemeDelivery;
export type ThemePublishingTarget = { github: boolean };
