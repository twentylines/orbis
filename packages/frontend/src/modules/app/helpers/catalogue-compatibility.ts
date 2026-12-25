export type CatalogueCompatibility = {
  catalog_format?: 'orbis' | 'umbrel';
  catalog_revision?: string;
  compatibility?: { supported: boolean; reasons: string[]; requires_auth: boolean; requires_https?: boolean };
  gallery?: string[];
  release_notes?: string;
};

export function catalogueInstallAllowed(app: { available: boolean; deprecated: boolean } & CatalogueCompatibility) {
  return app.available && !app.deprecated && app.compatibility?.supported !== false;
}

/** An installed copy that no longer can be installed does not hide a store that still offers the app. */
export function catalogueOffers(app: { available: boolean; sources?: { refusal?: string }[] }) {
  return app.available || Boolean(app.sources?.some(({ refusal }) => refusal === undefined));
}

export const catalogueRequiresDomain = ({ compatibility }: CatalogueCompatibility) =>
  Boolean(compatibility?.requires_auth || compatibility?.requires_https);

export function catalogueInstallDefaults(app: CatalogueCompatibility, initialValues?: Record<string, unknown>) {
  const values = app.catalog_format === 'umbrel' && app.catalog_revision ? { ...initialValues, umbrelRevision: app.catalog_revision } : initialValues;
  if (!catalogueRequiresDomain(app)) return values;
  return {
    ...values,
    ...(app.compatibility?.requires_auth && { enableAuth: true }),
    openPort: false,
    exposedLocal: Boolean(initialValues?.exposedLocal || !initialValues?.exposed),
  };
}

export function catalogueGallery(app: CatalogueCompatibility): string[] {
  return [...new Set(app.gallery ?? [])]
    .filter((url) => {
      try {
        const parsed = new URL(url);
        return parsed.protocol === 'https:' && !parsed.username && !parsed.password;
      } catch {
        return false;
      }
    })
    .slice(0, 8);
}
