import { createContext, type ReactNode } from 'react';

export type TrayPicture = 'tasks' | 'connection' | 'servers';
/** The tray of a theme draws every control as one small part. Null is the bar of Orbis. */
export const TrayFormContext = createContext<{ picture: (name: TrayPicture, fallback: ReactNode) => ReactNode } | null>(null);
