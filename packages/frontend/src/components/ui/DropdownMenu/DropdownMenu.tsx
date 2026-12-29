'use client';

import * as DropdownMenuPrimitive from '@radix-ui/react-dropdown-menu';
import { IconChevronDown } from '@tabler/icons-react';
import clsx from 'clsx';
import type * as React from 'react';
import { Children, createContext, useCallback, useContext, useLayoutEffect, useRef, useState } from 'react';
import { menuQuestion } from '../Dialog/pressed';
import { QuestionFormContext } from '../Dialog/question-form';
import { nameChildren, nameInside } from '../parts';
import { dropdownBoundaryOptions } from './dropdown-boundary';

const MenuOpenContext = createContext({ open: false, close: (): void => undefined });
const MenuBoundaryContext = createContext<HTMLElement | null>(null);

export function DropdownMenuBoundary({ container, children }: React.PropsWithChildren<{ container: HTMLElement | null }>) {
  return <MenuBoundaryContext.Provider value={container}>{children}</MenuBoundaryContext.Provider>;
}
const DropdownMenu = ({
  modal = false,
  open,
  defaultOpen = false,
  onOpenChange,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Root>) => {
  const [internalOpen, setInternalOpen] = useState(defaultOpen);
  const expanded = open ?? internalOpen;
  const change = (next: boolean) => {
    if (open === undefined) setInternalOpen(next);
    onOpenChange?.(next);
  };
  return (
    <MenuOpenContext.Provider value={{ open: expanded, close: () => change(false) }}>
      <DropdownMenuPrimitive.Root {...props} modal={modal} open={expanded} onOpenChange={change} />
    </MenuOpenContext.Provider>
  );
};

const DropdownMenuTrigger = DropdownMenuPrimitive.Trigger;

export function DropdownMenuChevron({ part }: { part?: string }) {
  return <IconChevronDown part={part} className="orbis-menu-chevron" size={18} stroke={1.75} aria-hidden="true" />;
}

const DropdownMenuGroup = DropdownMenuPrimitive.Group;

const menuTrigger = (menu: HTMLDivElement | null) => {
  const id = menu?.getAttribute('aria-labelledby');
  return id ? document.getElementById(id) : null;
};

const DropdownMenuContent = ({
  className,
  sideOffset = 4,
  onInteractOutside,
  onEscapeKeyDown,
  ref,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Content>) => {
  const content = useRef<HTMLDivElement | null>(null);
  const { open, close } = useContext(MenuOpenContext);
  const [asking, setAsking] = useState(false);
  /** The question takes the focus before this is drawn again. */
  const holds = useRef(false);
  const answered = useRef(close);
  answered.current = close;
  const boundary = dropdownBoundaryOptions(useContext(MenuBoundaryContext));
  const attach = useCallback(
    (node: HTMLDivElement | null) => {
      content.current = node;
      const cleanup = typeof ref === 'function' ? ref(node) : undefined;
      if (ref && typeof ref !== 'function') ref.current = node;
      const ask = ({ type }: Event) => {
        holds.current = type === menuQuestion.asked;
        setAsking(holds.current);
        if (type === menuQuestion.answered) answered.current();
      };
      for (const event of Object.values(menuQuestion)) node?.addEventListener(event, ask);
      return () => {
        for (const event of Object.values(menuQuestion)) node?.removeEventListener(event, ask);
        content.current = null;
        if (typeof cleanup === 'function') cleanup();
        else if (typeof ref === 'function') ref(null);
        else if (ref) ref.current = null;
      };
    },
    [ref],
  );
  useLayoutEffect(() => {
    const menu = content.current;
    if (open && document.activeElement === menuTrigger(menu)) menu?.focus({ preventScroll: true });
  }, [open]);
  return (
    <DropdownMenuPrimitive.Portal {...boundary.portal}>
      <DropdownMenuPrimitive.Content
        part="menu"
        {...boundary.content}
        sideOffset={sideOffset}
        className={clsx('orbis-dropdown-menu d-block position-relative', className)}
        {...props}
        ref={attach}
        inert={asking || props.inert}
        onInteractOutside={(event) => {
          if (holds.current) event.preventDefault();
          onInteractOutside?.(event);
          const trigger = menuTrigger(content.current);
          if (event.target instanceof Node && trigger?.contains(event.target)) event.preventDefault();
        }}
        onEscapeKeyDown={(event) => {
          onEscapeKeyDown?.(event);
          if (!event.defaultPrevented) menuTrigger(content.current)?.focus({ preventScroll: true });
        }}
      />
    </DropdownMenuPrimitive.Portal>
  );
};

const DropdownMenuItem = ({
  className,
  inset,
  children,
  asChild,
  asks,
  onSelect,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Item> & {
  inset?: boolean;
  /** Opens a question. The menu stays under it, because the question grows out of this entry. */
  asks?: boolean;
}) => {
  const stays = useContext(QuestionFormContext) === null && asks;
  return (
    <DropdownMenuPrimitive.Item
      data-asks={stays || undefined}
      onSelect={(event) => {
        if (stays) event.preventDefault();
        onSelect?.(event);
      }}
      part="menu.item"
      asChild={asChild}
      className={clsx('dropdown-item orbis-menu-item cursor-pointer', inset && 'ps-1', className)}
      {...props}
    >
      {asChild
        ? nameInside(children, { part: 'menu.item.icon' }, { part: 'menu.item.label' })
        : nameChildren(
            Children.map(children, (child) => (typeof child === 'string' || typeof child === 'number' ? <span>{child}</span> : child)),
            { part: 'menu.item.icon' },
            { part: 'menu.item.label' },
          )}
    </DropdownMenuPrimitive.Item>
  );
};

const DropdownMenuLabel = ({
  className,
  inset,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Label> & {
  inset?: boolean;
}) => <DropdownMenuPrimitive.Label className={clsx('dropdown-header', inset && 'pl-8', className)} {...props} />;

const DropdownMenuSeparator = ({ className, ...props }: React.ComponentProps<typeof DropdownMenuPrimitive.Separator>) => (
  <DropdownMenuPrimitive.Separator part="menu.separator" className={clsx('dropdown-divider', className)} {...props} />
);

export { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuGroup, DropdownMenuSeparator };
