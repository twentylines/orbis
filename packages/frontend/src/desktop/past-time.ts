import { createContext } from 'react';

/** The time a Home of the past is drawn for. Without it, Home shows the present. */
export const PastTime = createContext<number | null>(null);
