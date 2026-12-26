import { useUserContext } from '@/context/user-context';
import type React from 'react';
import { useLayoutEffect } from 'react';
import type { ResolvedColourMode } from '@/desktop/colour-mode';

type Props = {
  children: React.ReactNode;
  initialTheme?: string;
  colourMode?: ResolvedColourMode;
};

export const ThemeProvider = ({ children, initialTheme, colourMode }: Props) => {
  const { themeBase, themeColor } = useUserContext();

  useLayoutEffect(() => {
    if (themeBase) {
      document.body.dataset.bsThemeBase = themeBase;
    }

    if (themeColor) {
      document.body.dataset.bsThemePrimary = themeColor;
    }

    document.body.dataset.bsTheme = colourMode ?? initialTheme ?? 'light';
  }, [colourMode, initialTheme, themeBase, themeColor]);

  return children;
};
