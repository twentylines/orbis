import { resolveTemplate } from '@runtipi/common/schemas/template-view';
import { endings, type Ending } from '@runtipi/common/schemas/theme/registry';
import type { TemplateNode } from '@runtipi/common/schemas/theme/template';
import type { WidgetRow } from '@runtipi/common/schemas/widgets';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import { useState } from 'react';
import { Dialog, DialogContent } from '@/components/ui/Dialog/Dialog';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/Select/Select';
import { useDesktopPreferences } from '@/desktop/preferences';
import { useTemplateActions } from '@/modules/widgets/template-actions';
import { own, TemplateView, type TemplateHost } from '@/modules/widgets/template-view';
import { useFormat } from '../templates/page-arrangement';
import { useThemeScope } from '../templates/theme-scope';
import { createPictures, type Icons } from './pictures';
import type { PowerBoxProps } from './power-question';
import './shell.css';

const both = (text: string) => ({ orbis: text, server: text });
type Target = 'orbis' | 'server';
const choices: Record<Ending, { title: string; icon: string; detail: Record<Target, string> }> = {
  'log-out': { title: 'Log out', icon: 'log-out', detail: both('Ends your session. Your apps keep running.') },
  'suspend-orbis': { title: 'Suspend Orbis', icon: 'suspend', detail: both('Pauses Orbis to free memory. Your apps keep running.') },
  restart: {
    title: 'Restart',
    icon: 'restart',
    detail: { orbis: 'Restarts Orbis. Your apps keep running.', server: 'Restarts the server and interrupts every app.' },
  },
  'turn-off': {
    title: 'Turn off',
    icon: 'power',
    detail: { orbis: 'Turns Orbis off. Your apps keep running.', server: 'Stops every app and turns the server off.' },
  },
};
const kept = 'Your apps keep running.';
const said: Record<Target, Record<string, string>> = {
  orbis: { 'power.target': 'orbis', 'power.title': 'Turn off Orbis', 'power.text': kept },
  server: { 'power.target': 'server', 'power.title': 'Turn off this server', 'power.text': 'Turn off and Restart stop all apps.' },
};
const actionOf = ({ id }: WidgetRow) => endings.find((action) => id === `choice:${action}`);

/** Draws power.html. Escape and a click beside it close it whatever the template holds. */
export function createPowerBox({ nodes, asset, icons = {} }: { nodes: readonly TemplateNode[]; asset: TemplateHost['asset']; icons?: Icons }) {
  const picture = createPictures(icons, asset);

  return function PowerBox({ close, logOut }: PowerBoxProps) {
    const { press, able, question } = useTemplateActions({ 'log-out': logOut });
    const target = useDesktopPreferences().preferences.powerControl ?? 'orbis';
    const meant = (action: string) => (action === 'restart' || action === 'turn-off' ? `${action}-${target}` : action);
    const offered = endings.filter((action) => able(meant(action)));
    const [chosen, choose] = useState<Ending>('log-out');
    const scope = useThemeScope(nodes, {
      values: {
        ...(able(meant('turn-off')) ? said[target] : { 'power.title': 'Log out', 'power.text': kept }),
        'choice.detail': choices[chosen].detail[target],
      },
      lists: {
        choices: offered.map((action): WidgetRow => ({ id: `choice:${action}`, ...choices[action], detail: choices[action].detail[target] })),
      },
    });
    const format = useFormat();
    const done = (run: (() => void) | undefined) =>
      run &&
      (() => {
        close();
        run();
      });
    const host: TemplateHost = {
      asset,
      picture,
      press: ({ action, target: place }) =>
        action === 'cancel' ? close : done(press({ action: meant(action === 'confirm-choice' ? chosen : action), ...(place && { target: place }) })),
      slot: ({ name }) =>
        name === 'choice' ? (
          <Select value={chosen} onValueChange={(value) => choose(value as Ending)}>
            <SelectTrigger aria-label="What to do">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {offered.map((action) => (
                <SelectItem key={action} value={action}>
                  {choices[action].title}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : null,
      part: (node, children) => {
        if (node.name !== 'power.choice') return undefined;
        const action = node.press ?? (node.row && { action: actionOf(node.row) ?? 'cancel' });
        const run = action && host.press(action);
        return run ? (
          <button type="button" part="power.choice" className="shell-control" data-action={action.action} {...own(node.classes)} onClick={run}>
            {children}
          </button>
        ) : null;
      },
    };
    return (
      <>
        <Dialog open onOpenChange={(open) => open || close()}>
          <DialogContent
            kind="power"
            size="sm"
            hideClose
            aria-describedby={undefined}
            onOpenAutoFocus={(event) => {
              const first =
                event.target instanceof HTMLElement && event.target.querySelector<HTMLElement>('[part~="power.choice"], [part~="select"], button');
              if (!first) return;
              event.preventDefault();
              first.focus({ preventScroll: true });
            }}
          >
            <DialogPrimitive.Title hidden>End your session</DialogPrimitive.Title>
            <TemplateView nodes={resolveTemplate(nodes, scope, format)} host={host} />
          </DialogContent>
        </Dialog>
        {question}
      </>
    );
  };
}
