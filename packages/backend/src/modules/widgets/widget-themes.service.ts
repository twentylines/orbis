import { ThemeStoreService } from '@/modules/themes/theme-store.service';
import { Injectable } from '@nestjs/common';
import { mergeTokens } from '@runtipi/common/schemas/theme/manifest';
import { orbisLook, type WidgetLook } from '@runtipi/common/schemas/widget-looks';

export type InstalledLook = WidgetLook & { active: boolean; about: string };
const orbis = { ...orbisLook, about: 'Calm and light, with round tiles of glass on a picture. It is the look without a theme.' };

/** The themes a widget has to look right in: Orbis itself and every installed one that works, the one of this account first. */
@Injectable()
export class WidgetThemesService {
  constructor(private readonly themes: ThemeStoreService) {}

  async looks(user: number): Promise<InstalledLook[]> {
    const known = await this.themes.installed();
    const { theme: chosen, look, scheme } = await this.themes.current(user);
    const active = look ? chosen : null;
    const found = await Promise.all(
      known.themes.map(async (theme): Promise<InstalledLook[]> => {
        const loaded = await this.themes.load(theme);
        if ('reason' in loaded) return [];
        const { manifest } = loaded;
        const { light, dark } = mergeTokens(manifest, theme.id === active ? scheme : null);
        const surface = (value: unknown, otherwise: string) => (typeof value === 'string' ? value : otherwise);
        const day = surface(light.surface, orbisLook.surface.light);
        return [
          {
            id: theme.id,
            name: theme.name,
            active: theme.id === active,
            about: (manifest.description ?? '').slice(0, 300),
            text: typeof light['font-size'] === 'number' ? light['font-size'] : orbisLook.text,
            surface: { light: day, dark: surface(dark.surface, light.surface === undefined ? orbisLook.surface.dark : day) },
          },
        ];
      }),
    );
    return [{ ...orbis, active: active === null }, ...found.flat()].sort((left, right) => Number(right.active) - Number(left.active));
  }
}
