import { useUserContext } from '@/context/user-context';
import { useUIStore } from '@/stores/ui-store';
import type React from 'react';
import { useLayoutEffect } from 'react';
import type { ResolvedColourMode } from '@/desktop/colour-mode';

type Props = {
  children: React.ReactNode;
  initialTheme?: string;
  colourMode?: ResolvedColourMode;
};

export const ThemeProvider = (props: Props) => {
  const { children, initialTheme, colourMode } = props;
  const { themeBase, themeColor } = useUserContext();

  const theme = useUIStore((state) => state.theme);
  const setDarkMode = useUIStore((state) => state.setDarkMode);

  useLayoutEffect(() => {
    if (themeBase) {
      document.body.dataset.bsThemeBase = themeBase;
    }

    if (themeColor) {
      document.body.dataset.bsThemePrimary = themeColor;
    }

    const resolved = colourMode ?? theme ?? initialTheme ?? 'light';
    document.body.dataset.bsTheme = resolved;
    if (theme !== resolved) setDarkMode(resolved === 'dark');
  }, [colourMode, initialTheme, setDarkMode, theme, themeBase, themeColor]);

  return children;
};
