import { createFormat, resolveTemplate } from '@runtipi/common/schemas/template-view';
import type { TemplateNode } from '@runtipi/common/schemas/theme/template';
import { useState, type ComponentType, type PropsWithChildren } from 'react';
import { readCachedDesktopPreferences } from '@/desktop/preferences';
import { useMinute } from '@/modules/widgets/widget-data';
import { TemplateView, type TemplateHost } from '@/modules/widgets/template-view';
import { namesIn, themeTypes } from '../templates/template-names';

export type LoginScreenProps = PropsWithChildren<{ server: string; first?: boolean }>;

/** Turns login.html into the page around the sign-in form. Nobody is signed in yet, so it knows the name of the server and the time. */
export function createLoginScreen(nodes: readonly TemplateNode[], asset: TemplateHost['asset']): ComponentType<LoginScreenProps> {
  const names = namesIn(nodes);
  const hasClock = names.has('clock.time') || names.has('clock.date');
  return function LoginScreen({ server, first = false, children }) {
    const now = useMinute(hasClock);
    const [format] = useState(() => createFormat({ hour12: readCachedDesktopPreferences().appearance.timeFormat === '12h' }));
    const values = { 'server.name': server, 'login.first': first, 'clock.time': now, 'clock.date': now };
    return (
      <TemplateView
        nodes={resolveTemplate(nodes, { types: themeTypes, lists: {}, values }, format)}
        host={{
          asset,
          press: () => undefined,
          slot: ({ name }) =>
            name === 'form' ? (
              <div key="form" className="desktop-auth-form">
                {children}
              </div>
            ) : null,
        }}
      />
    );
  };
}
