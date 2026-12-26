export class SettingsBundleApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly reason?: 'password' | 'totp',
  ) {
    super(message);
  }
}
