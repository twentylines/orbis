export const signInIdentifierMessage = 'Enter your username or email.';
export const signInPasswordMessage = 'Enter your password.';

// Sign-in must continue to accept existing identifiers, including reserved or
// legacy values that are no longer accepted for new accounts.
export const isSignInIdentifier = (value: string) => value.trim().length > 0;
export const isSignInPassword = (value: string) => value.length > 0;
