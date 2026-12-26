import * as Menu from '@radix-ui/react-dropdown-menu';
import type { ReactNode } from 'react';
import { own, TemplateView, type TemplateHost } from '@/modules/widgets/template-view';
import type { Part } from './shell-parts';

export type MenuLine = {
  run?: (() => void) | undefined;
  /** It exists, but not right now. */
  grey?: boolean;
  ticked?: boolean | undefined;
};

/** Draws menu.item and menu.separator of a template inside an open menu. `lineOf` says what a line does; null leaves it out. */
export function drawMenuPart(node: Part, children: ReactNode, host: TemplateHost, lineOf: (node: Part) => MenuLine | null): ReactNode | undefined {
  if (node.name === 'menu.separator') return <Menu.Separator part="menu.separator" className="dropdown-divider" {...own(node.classes)} />;
  if (node.name !== 'menu.item') return undefined;
  const inner = node.children.find((child) => child.type === 'part' && child.name === 'menu');
  const marks = {
    part: 'menu.item',
    className: 'dropdown-item orbis-menu-item cursor-pointer',
    'data-kind': node.block?.kind,
    ...own(node.classes),
  };
  const off = node.block?.off === true;
  if (inner && 'children' in inner)
    return (
      <Menu.Sub>
        <Menu.SubTrigger {...marks} data-submenu disabled={off}>
          <TemplateView nodes={node.children.filter((child) => child !== inner)} host={host} />
        </Menu.SubTrigger>
        <Menu.Portal>
          <Menu.SubContent part="menu" className="orbis-dropdown-menu d-block" {...('classes' in inner ? own(inner.classes) : {})}>
            <TemplateView nodes={inner.children} host={host} />
          </Menu.SubContent>
        </Menu.Portal>
      </Menu.Sub>
    );
  const line = lineOf(node);
  if (!line) return null;
  const { run, grey, ticked = node.block?.checked } = line;
  if (!run && !grey && !off) return null;
  const shared = { ...marks, disabled: off || !run, onSelect: () => run?.() };
  return ticked === undefined ? (
    <Menu.Item {...shared} data-destructive={node.press?.action === 'uninstall-app' || undefined}>
      {children}
    </Menu.Item>
  ) : (
    <Menu.CheckboxItem {...shared} checked={ticked}>
      {children}
    </Menu.CheckboxItem>
  );
}
