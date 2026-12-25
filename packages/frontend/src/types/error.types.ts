export class TranslatableError extends Error {
  constructor(
    message: string,
    public intlParams?: Record<string, string>,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'TranslatableError';
  }
}
