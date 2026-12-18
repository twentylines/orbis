import fs from 'node:fs/promises';
import path from 'node:path';
import { Injectable } from '@nestjs/common';

const LOCALE_PATTERN = /^[A-Za-z0-9_-]{2,16}$/;
const MAX_CACHED_LOCALES = 4;

@Injectable()
export class I18nService {
  private readonly directory: string;
  private readonly cache = new Map<string, Record<string, unknown>>();

  constructor() {
    this.directory =
      process.env.NODE_ENV === 'production'
        ? path.join(process.cwd(), 'assets', 'translations')
        : path.join(process.cwd(), 'src', 'modules', 'i18n', 'translations');
  }

  private async loadLocale(locale: string): Promise<Record<string, unknown> | undefined> {
    if (!LOCALE_PATTERN.test(locale)) return undefined;
    const cached = this.cache.get(locale);
    if (cached) {
      this.cache.delete(locale);
      this.cache.set(locale, cached);
      return cached;
    }
    try {
      const raw = await fs.readFile(path.join(this.directory, `${locale}.json`), 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
      const bundle = parsed as Record<string, unknown>;
      if (this.cache.size >= MAX_CACHED_LOCALES) {
        const oldest = this.cache.keys().next().value;
        if (oldest !== undefined) this.cache.delete(oldest);
      }
      this.cache.set(locale, bundle);
      return bundle;
    } catch {
      return undefined;
    }
  }

  async getTranslation(language: string, _namespace: string) {
    return (await this.loadLocale(language)) ?? (language !== 'en' ? await this.loadLocale('en') : undefined);
  }
}
