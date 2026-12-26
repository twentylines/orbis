import { createContext, use, useId, useRef, useState, type Dispatch, type KeyboardEvent, type ReactNode, type SetStateAction } from 'react';
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '@/components/ui/DropdownMenu/DropdownMenu';
import { own, TemplateView, type TemplateHost } from '@/modules/widgets/template-view';
import { drawMenuPart, type MenuLine } from './menu-lines';
import type { Part } from './shell-parts';

/** Which menu of a row of menus is open. */
const RowContext = createContext<{ open: string | null; setOpen: Dispatch<SetStateAction<string | null>> } | null>(null);
export function MenuRow({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState<string | null>(null);
  return <RowContext value={{ open, setOpen }}>{children}</RowContext>;
}

type Opened = { node: Part; host: TemplateHost; lineOf: (node: Part) => MenuLine | null; inFront?: (() => boolean) | undefined };

/** A menu in a bar. Once one is open, the pointer and the arrow keys go on to its neighbours. */
export function BarMenu({
  part,
  classes,
  words,
  menu,
}: {
  part: 'menubar.item' | 'toolbar.button';
  classes: string[];
  words: ReactNode;
  menu: Omit<Opened, 'node'> & { node: Part };
}) {
  const id = useId();
  const row = use(RowContext);
  const [alone, setAlone] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const opened = row ? row.open === id : alone;
  const setOpened = (open: boolean) => (row ? row.setOpen((before) => (open ? id : before === id ? null : before)) : setAlone(open));
  const step = (event: KeyboardEvent) => {
    if (!row || event.defaultPrevented || !['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
    if (event.key === 'ArrowRight' && (event.target as HTMLElement).closest('[data-submenu]')) return;
    const all = [...(button.current?.parentElement?.closest('[part~="window.menubar"]') ?? document).querySelectorAll('[part~="menubar.item"]')];
    const at = all.indexOf(button.current as Element);
    const next = all[(at + (event.key === 'ArrowRight' ? 1 : -1) + all.length) % all.length];
    const target = next instanceof HTMLElement ? next.dataset.menu : undefined;
    if (!target || target === id) return;
    event.preventDefault();
    row.setOpen(target);
  };
  const host: TemplateHost = {
    ...menu.host,
    part: (node, children) => drawMenuPart(node, children, host, menu.lineOf) ?? menu.host.part?.(node, children),
  };
  return (
    <DropdownMenu open={opened} onOpenChange={setOpened} modal={false}>
      <DropdownMenuTrigger asChild>
        <button
          ref={button}
          type="button"
          part={part}
          className="shell-control"
          data-menu={id}
          {...own(classes)}
          onPointerEnter={() => {
            if (row?.open && row.open !== id) row.setOpen(id);
          }}
        >
          {words}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        sideOffset={0}
        className="bar-menu"
        {...own(menu.node.classes)}
        onKeyDown={step}
        onCloseAutoFocus={(event) => {
          // The keyboard belongs to the neighbour that is open now, or to the window that was just opened.
          if ((row?.open && row.open !== id) || (menu.inFront && !menu.inFront())) event.preventDefault();
        }}
      >
        <TemplateView nodes={menu.node.children} host={host} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** menubar.item and toolbar.button of a template: a menu when there is one inside, or an action. */
export function drawBarPart(node: Part, host: TemplateHost, lineOf: Opened['lineOf'], inFront?: () => boolean): ReactNode | undefined {
  if (node.name !== 'menubar.item' && node.name !== 'toolbar.button') return undefined;
  const menu = node.children.find((child): child is Part => child.type === 'part' && child.name === 'menu');
  const words = <TemplateView nodes={node.children.filter((child) => child !== menu)} host={host} />;
  if (menu) return <BarMenu part={node.name} classes={node.classes} words={words} menu={{ node: menu, host, lineOf, inFront }} />;
  const line = lineOf(node);
  if (!line || (!line.run && !line.grey)) return null;
  return (
    <button
      type="button"
      part={node.name}
      className="shell-control"
      data-action={node.press?.action}
      aria-pressed={line.ticked}
      disabled={!line.run}
      {...own(node.classes)}
      onClick={() => line.run?.()}
    >
      {words}
    </button>
  );
}
