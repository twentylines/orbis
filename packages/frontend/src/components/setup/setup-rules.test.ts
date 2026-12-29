import { expect, test } from 'bun:test';
import { firstProblem, hintOf, problemOf, type You } from './setup-rules';

const you = (user: string, password = '', again = ''): You => ({ user, password, again });

test('a name has to be one the server accepts', () => {
  for (const user of ['sam', 'sam.lee', 'sam@example.com', 'S4m_'])
    expect([user, problemOf('user', you(user), '')]).toEqual([user, user === 'S4m_' ? 'Start and end with a letter or number' : '']);
  for (const user of ['', 'sa', 'sam lee', 'sam@example', 'säm', '-sam', 'x'.repeat(65)]) expect(problemOf('user', you(user), '')).not.toBe('');
});

test('only the length of a password cannot be passed over', () => {
  const doubts = {
    password1: 'Too easy to guess',
    'sam-likes-tea-4': 'Your name is in it',
    moonlightwalk: 'It has no number',
    '7391846205': 'It has no letters',
  };
  for (const [password, doubt] of Object.entries(doubts)) {
    const typed = you('sam', password, password);
    expect(problemOf('password', typed, '')).toBe(doubt);
    expect(hintOf(typed, '', 'password').canAccept).toBe(true);
    expect(firstProblem(typed, password)).toBeUndefined();
  }
  const short = you('sam', 'x7k2', 'x7k2');
  expect(problemOf('password', short, 'x7k2')).toBe('Needs 4 more characters');
  expect(hintOf(short, 'x7k2', 'password').canAccept).toBe(false);
});

test('an accepted password is doubted again once it changes', () => {
  expect(problemOf('password', you('sam', 'moonlightwalk'), 'moonlightwalk')).toBe('');
  expect(problemOf('password', you('sam', 'moonlightwalks'), 'moonlightwalk')).toBe('It has no number');
});

test('half of the second password is not called wrong', () => {
  expect(hintOf(you('sam', 'moonlight42', 'moon'), '').text).toBe('');
  expect(hintOf(you('sam', 'moonlight42', 'mood'), '').text).toBe('The two passwords are different');
  expect(firstProblem(you('sam', 'moonlight42', 'moon'), '')).toBe('again');
  expect(firstProblem(you('sam', 'moonlight42', 'moonlight42'), '')).toBeUndefined();
});
