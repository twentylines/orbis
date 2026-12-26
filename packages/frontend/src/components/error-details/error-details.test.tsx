import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ErrorDetails } from './error-details';
import { plainLine } from './plain-line';

const copyText = vi.hoisted(() => vi.fn(async (_text: string) => true));
vi.mock('@/lib/clipboard', () => ({ copyText }));
afterEach(() => copyText.mockClear());

const docker =
  'The app could not be started. failed to set up container networking: driver failed programming external connectivity on endpoint adguard_migrated-adguard-1 (45edb0ab6f0c5a1e): failed to bind host port 0.0.0.0:53/tcp: address already in use';

it('keeps plain reasons whole and cuts technical ones', () => {
  const plain = 'The disk is full. Free some space on 192.168.1.4, then install the app again.';
  expect(plainLine(plain)).toEqual({ line: plain, more: false });
  expect(plainLine(docker)).toEqual({ line: 'The app could not be started.', more: true });
  expect(plainLine('Pull failed:\nmanifest unknown\n')).toEqual({ line: 'Pull failed', more: true });
  expect(plainLine(docker.slice(30))).toEqual({ line: 'failed to set up container networking', more: true });
  const endless = plainLine('x'.repeat(4000));
  expect(endless.more).toBe(true);
  expect(endless.line.length).toBeLessThan(130);
  expect(plainLine('')).toEqual({ line: '', more: false });
});

it('opens the whole text and copies it', async () => {
  render(<ErrorDetails error={docker} part="notification.text" />);
  expect(screen.getByText('The app could not be started.').getAttribute('part')).toBe('notification.text');
  const toggle = screen.getByRole('button', { name: 'Details' });
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  expect(screen.queryByRole('button', { name: 'Copy' })).toBeNull();
  expect(screen.getByText(docker).closest('[inert]')).toBeTruthy();
  fireEvent.click(toggle);
  expect(screen.getByText(docker).closest('[inert]')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
  expect(await screen.findByRole('button', { name: 'Copied' })).toBeTruthy();
  expect(copyText).toHaveBeenCalledWith(docker);
});

it('says the given summary, and offers no details without more to say', () => {
  const view = render(<ErrorDetails error={docker} summary="Port 53 is taken." />);
  expect(screen.getByText('Port 53 is taken.')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Details' })).toBeTruthy();
  view.rerender(<ErrorDetails error="The disk is full." />);
  expect(screen.queryByRole('button')).toBeNull();
});
