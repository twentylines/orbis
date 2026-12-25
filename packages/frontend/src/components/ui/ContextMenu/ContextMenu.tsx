'use client';

import * as ContextMenuPrimitive from '@radix-ui/react-context-menu';
import clsx from 'clsx';
import type * as React from 'react';
import { nameChildren, nameInside } from '../parts';

const ContextMenu = ContextMenuPrimitive.Root;

const ContextMenuTrigger = ContextMenuPrimitive.Trigger;

const ContextMenuContent = ({ className, ...props }: React.ComponentProps<typeof ContextMenuPrimitive.Content>) => (
  <ContextMenuPrimitive.Portal>
    <ContextMenuPrimitive.Content part="menu" className={clsx('orbis-dropdown-menu', className)} {...props} />
  </ContextMenuPrimitive.Portal>
);

const ContextMenuItem = ({
  className,
  inset,
  children,
  ...props
}: React.ComponentProps<typeof ContextMenuPrimitive.Item> & {
  inset?: boolean;
}) => (
  <ContextMenuPrimitive.Item part="menu.item" className={clsx('dropdown-item orbis-menu-item cursor-pointer', inset && 'ps-2', className)} {...props}>
    {(props.asChild ? nameInside : nameChildren)(children, { part: 'menu.item.icon' }, { part: 'menu.item.label' })}
  </ContextMenuPrimitive.Item>
);

export { ContextMenu, ContextMenuTrigger, ContextMenuContent, ContextMenuItem };
