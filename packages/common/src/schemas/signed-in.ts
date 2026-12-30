import { type } from 'arktype';

/** How many days somebody stays signed in on a device. */
export const signedInDays = [1, 7, 30] as const;
export type SignedInDays = (typeof signedInDays)[number];
export const signedInChoiceSchema = type({ '+': 'reject', days: type.enumerated(...signedInDays) });
export const signedInDevicesSchema = type({
  days: type.enumerated(...signedInDays),
  devices: type({
    id: /^[a-f0-9]{32}$/,
    here: 'boolean',
    agent: 'string | null',
    address: 'string | null',
    mac: 'string | null',
    signedInAt: 'number.integer | null',
    usedAt: 'number.integer | null',
  }).array(),
  locked: type({
    id: 'string.uuid',
    agent: 'string | null',
    address: 'string | null',
    mac: 'string | null',
    lockedAt: 'number.integer',
    tries: 'number.integer',
  }).array(),
});
export type SignedInDevices = typeof signedInDevicesSchema.infer;
export type SignedInDevice = SignedInDevices['devices'][number];
export type LockedDevice = SignedInDevices['locked'][number];

/** Nobody can sign in any more once this many devices were locked. */
export const lockdownChoiceSchema = type({ '+': 'reject', enabled: 'boolean', devices: '1 <= number.integer <= 20', keepSignedIn: 'boolean' });
export type LockdownChoice = typeof lockdownChoiceSchema.infer;
export const lockdownSchema = type({ enabled: 'boolean', devices: 'number.integer', keepSignedIn: 'boolean', since: 'number.integer | null' });
export type Lockdown = typeof lockdownSchema.infer;
/** Why the sign-in page takes no password. */
export const signInLockSchema = type({ lock: 'null' })
  .or({ lock: "'device'", address: 'string | null' })
  .or({ lock: "'lockdown'", keepSignedIn: 'boolean' });
export type SignInLock = typeof signInLockSchema.infer;
