import { reservedUsernames } from '@runtipi/common/schemas/account-identifier';

export type Secret = 'user' | 'password' | 'again' | 'code';
/** Without a code on the screen of the server, `code` is null. */
export type You = Record<Exclude<Secret, 'code'>, string> & { code: string | null };
export const secretsOf = (you: You): Secret[] => ['user', 'password', 'again', ...(you.code === null ? [] : (['code'] as const))];

const easy =
  /^(password|passwort|letmein|welcome|qwerty|qwertz|abc|admin|iloveyou|test)?[\W_]*(1234567890|123456789|12345678|1234567|123456|12345|1234|123|12|1|\d{4})?[\W_]*$/i;

function nameProblem(user: string) {
  const name = user.trim();
  if (!name) return 'Your name is missing';
  if (name.includes('@')) return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(name) ? '' : 'This email address is not complete';
  if (/\s/.test(name)) return 'A name can’t have spaces';
  if (/[^a-z0-9._-]/i.test(name)) return 'Only letters, numbers, dots, _ and -';
  if (name.length < 3) return '3 characters or more';
  if (name.length > 64) return '64 characters or less';
  if (!/^[a-z0-9].*[a-z0-9]$/i.test(name)) return 'Start and end with a letter or number';
  return (reservedUsernames as readonly string[]).includes(name.toLowerCase()) ? `“${name}” is reserved` : '';
}

/** What speaks against a password that is long enough. Whoever chose it may use it anyway. */
function passwordDoubt({ user, password }: You, accepted: string) {
  const name = (user.trim().split('@')[0] ?? '').toLowerCase();
  if (accepted === password) return '';
  if (easy.test(password)) return 'Too easy to guess';
  if (name.length > 2 && password.toLowerCase().includes(name)) return 'Your name is in it';
  if (!/\d/.test(password)) return 'It has no number';
  return /\p{L}/u.test(password) ? '' : 'It has no letters';
}

function codeProblem(code: string | null) {
  if (code === null || code.length === 4) return '';
  return code ? 'The code has 4 digits' : 'The code is on the screen of the server';
}

export function problemOf(field: Secret, you: You, accepted: string) {
  if (field === 'user') return nameProblem(you.user);
  if (field === 'code') return codeProblem(you.code);
  if (field === 'again') return you.again ? (you.again === you.password ? '' : 'The two passwords are different') : 'Enter it once more';
  const missing = 8 - you.password.length;
  if (!you.password) return 'Your password is missing';
  return missing > 0 ? `Needs ${missing} more ${missing === 1 ? 'character' : 'characters'}` : passwordDoubt(you, accepted);
}
export const firstProblem = (you: You, accepted: string) => secretsOf(you).find((field) => problemOf(field, you, accepted));

const visibleWhileTyping = (you: You, accepted: string): Secret | undefined => {
  if (/[^a-z0-9._@+-]/i.test(you.user.trim())) return 'user';
  if (you.password && problemOf('password', you, accepted)) return 'password';
  if (you.again && !you.password.startsWith(you.again)) return 'again';
  return you.code === '' ? 'code' : undefined;
};

/** The one line under the fields. `asked` is the field somebody tried to leave. */
export function hintOf(you: You, accepted: string, asked?: Secret) {
  const told = asked && problemOf(asked, you, accepted) ? asked : undefined;
  const field = told ?? visibleWhileTyping(you, accepted);
  const text = field ? problemOf(field, you, accepted) : '';
  return {
    field,
    text,
    wrong: Boolean(told || (field && field !== 'password' && field !== 'code')),
    canAccept: field === 'password' && text !== '' && text === passwordDoubt(you, accepted) && you.password.length >= 8,
  };
}
