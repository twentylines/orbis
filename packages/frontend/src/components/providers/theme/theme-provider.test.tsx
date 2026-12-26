import Cookies from 'js-cookie';
import { render } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { ThemeProvider } from './theme-provider';

vi.mock('@/context/user-context', () => ({ useUserContext: () => ({}) }));

it('changes dashboard colours without overwriting the theme cookie of apps on sibling ports', () => {
  Cookies.set('theme', 'simple');
  try {
    const { rerender } = render(<ThemeProvider colourMode="dark">Orbis</ThemeProvider>);
    expect(document.body.dataset.bsTheme).toBe('dark');
    rerender(<ThemeProvider colourMode="light">Orbis</ThemeProvider>);
    expect(document.body.dataset.bsTheme).toBe('light');
    expect(document.cookie).toContain('theme=simple');
  } finally {
    Cookies.remove('theme');
  }
});
