import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { type Card, SetupCards, type SetupValues } from './setup-cards';

vi.mock('./setup-motion', () => ({ shake: () => undefined }));
afterEach(cleanup);
const apps = ['Jellyfin', 'Immich'].map((name) => ({ urn: `${name.toLowerCase()}:store`, name, form: {} }));
const all: Card[] = ['you', 'server', 'look', 'apps'];

function Setup({ onNext, cards = all, code = null }: { onNext: (card: Card) => void; cards?: Card[]; code?: string | null }) {
  const [open, setOpen] = useState<Card>(cards[0] ?? 'server');
  const [values, setValues] = useState<SetupValues>({
    you: { user: '', password: '', again: '', code },
    accepted: '',
    name: 'Atlas',
    picture: { device: 'mini', colour: 'blue' },
    look: { preset: 'frost', mode: 'dark' },
    apps: [],
  });
  return (
    <SetupCards
      ref={null}
      cards={cards}
      open={open}
      locked={undefined}
      values={values}
      offered={{ apps, waiting: false }}
      problem=""
      pictures
      onChange={(change) => setValues((current) => ({ ...current, ...change }))}
      onOpen={setOpen}
      onNext={() => onNext(open)}
    />
  );
}
const field = (name: string) => document.querySelector<HTMLInputElement>(`input[name="${name}"]`) as HTMLInputElement;
const enter = (value: string, shiftKey = false) => {
  const input = document.activeElement as HTMLInputElement;
  if (value) fireEvent.change(input, { target: { value } });
  fireEvent.keyDown(document.activeElement as Element, { key: 'Enter', shiftKey });
};

it('Enter walks through the fields and stops at the one that is wrong', () => {
  const next = vi.fn();
  render(<Setup onNext={next} />);
  field('username').focus();
  enter('sa');
  expect(document.activeElement).toBe(field('username'));
  expect(field('username').getAttribute('aria-invalid')).toBe('true');
  enter('sam');
  expect(document.activeElement).toBe(field('password'));
  enter('', true);
  expect(document.activeElement).toBe(field('username'));
  enter('');
  enter('moonlightwalk');
  expect(document.activeElement).toBe(field('password'));
  fireEvent.click(screen.getByRole('button', { name: 'Use it anyway' }));
  expect(document.activeElement).toBe(field('again'));
  enter('moonlightwalk');
  expect(next).toHaveBeenCalledExactlyOnceWith('you');
});

it('the arrow keys choose a look and only move between apps', () => {
  render(<Setup onNext={vi.fn()} cards={['look', 'apps']} />);
  const pressed = () => screen.getAllByRole('button', { pressed: true }).map((button) => button.getAttribute('aria-label'));
  fireEvent.keyDown(screen.getByRole('button', { name: 'Frost' }), { key: 'ArrowRight' });
  expect(pressed()).toEqual(['Ocean', 'Dark']);
  fireEvent.keyDown(screen.getByRole('button', { name: 'Burgundy' }), { key: 'ArrowDown' });
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Dark' }));
  fireEvent.keyDown(screen.getByRole('button', { name: 'Jellyfin', hidden: true }), { key: 'ArrowRight' });
  expect(pressed()).toEqual(['Ocean', 'Dark']);
  fireEvent.click(screen.getByRole('button', { name: 'Immich', hidden: true }));
  expect(screen.getByRole('button', { name: 'Immich', hidden: true }).getAttribute('aria-pressed')).toBe('true');
});

it('a server with a code on its screen also asks for that', () => {
  const next = vi.fn();
  render(<Setup onNext={next} code="" />);
  expect(screen.getByText('The code is on the screen of the server')).toBeTruthy();
  field('username').focus();
  enter('sam');
  enter('moonlight42');
  enter('moonlight42');
  expect(document.activeElement).toBe(field('code'));
  enter('48 2a');
  expect(field('code').value).toBe('482');
  expect(field('code').getAttribute('aria-invalid')).toBe('true');
  expect(next).not.toHaveBeenCalled();
  enter('4827');
  expect(next).toHaveBeenCalledExactlyOnceWith('you');
});
