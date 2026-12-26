import { useSyncExternalStore } from 'react';
import { firstScreenIsUp, onFirstScreenGone } from './first-screen';

const never = () => false;
export const useFirstScreenIsUp = () => useSyncExternalStore(onFirstScreenGone, firstScreenIsUp, never);
