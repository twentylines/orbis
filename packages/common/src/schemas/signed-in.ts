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
    signedInAt: 'number.integer | null',
    usedAt: 'number.integer | null',
  }).array(),
});
export type SignedInDevices = typeof signedInDevicesSchema.infer;
export type SignedInDevice = SignedInDevices['devices'][number];
