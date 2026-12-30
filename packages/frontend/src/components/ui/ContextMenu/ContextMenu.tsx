'use client';

import * as ContextMenuPrimitive from '@radix-ui/react-context-menu';
import clsx from 'clsx';
import type * as React from 'react';
import { createContext, useContext, useState } from 'react';
import { useMenuQuestion } from '../Dialog/pressed';
import { QuestionFormContext } from '../Dialog/question-form';
import { nameChildren, nameInside } from '../parts';

const CloseContext = createContext((): void => undefined);

const ContextMenu = (props: Omit<React.ComponentProps<typeof ContextMenuPrimitive.Root>, 'open' | 'onOpenChange'>) => {
  const [open, setOpen] = useState(false);
  return (
    <CloseContext.Provider value={() => setOpen(false)}>
      <ContextMenuPrimitive.Root {...props} open={open} onOpenChange={setOpen} />
    </CloseContext.Provider>
  );
};

const ContextMenuTrigger = ContextMenuPrimitive.Trigger;

const ContextMenuContent = ({ className, onInteractOutside, ...props }: Omit<React.ComponentProps<typeof ContextMenuPrimitive.Content>, 'ref'>) => {
  const { asking, holds, listen } = useMenuQuestion(useContext(CloseContext));
  return (
    <ContextMenuPrimitive.Portal>
      <ContextMenuPrimitive.Content
        part="menu"
        className={clsx('orbis-dropdown-menu', className)}
        {...props}
        ref={listen}
        inert={asking}
        onInteractOutside={(event) => {
          if (holds.current) event.preventDefault();
          onInteractOutside?.(event);
        }}
      />
    </ContextMenuPrimitive.Portal>
  );
};

const ContextMenuItem = ({
  className,
  inset,
  asks,
  onSelect,
  children,
  ...props
}: React.ComponentProps<typeof ContextMenuPrimitive.Item> & {
  inset?: boolean;
  /** Opens a question. The menu stays under it, because the question grows out of this entry. */
  asks?: boolean;
}) => {
  const stays = useContext(QuestionFormContext) === null && asks;
  return (
    <ContextMenuPrimitive.Item
      data-asks={stays || undefined}
      onSelect={(event) => {
        if (stays) event.preventDefault();
        onSelect?.(event);
      }}
      part="menu.item"
      className={clsx('dropdown-item orbis-menu-item cursor-pointer', inset && 'ps-2', className)}
      {...props}
    >
      {(props.asChild ? nameInside : nameChildren)(children, { part: 'menu.item.icon' }, { part: 'menu.item.label' })}
    </ContextMenuPrimitive.Item>
  );
};

export { ContextMenu, ContextMenuTrigger, ContextMenuContent, ContextMenuItem };
