import { isNewBareUsername } from '@runtipi/common/schemas/account-identifier';
import { type } from 'arktype';
import { isSignInIdentifier, isSignInPassword, signInIdentifierMessage, signInPasswordMessage } from './sign-in-fields';

const email = type('string.email');
export const accountIdentifierHint =
  'Use an email address or a username with 3–64 letters, numbers, dots, underscores or hyphens. Usernames must start and end with a letter or number; common system names are reserved.';
export const newAccountIdentifier = type('string')
  .narrow((value) => email.allows(value.trim()) || isNewBareUsername(value))
  .configure({ message: accountIdentifierHint });

export { signInIdentifierMessage, signInPasswordMessage };
export const signInAccountIdentifier = type('string')
  .narrow((value) => isSignInIdentifier(value))
  .configure({ message: signInIdentifierMessage });

export const signInPassword = type('string')
  .narrow((value) => isSignInPassword(value))
  .configure({ message: signInPasswordMessage });
