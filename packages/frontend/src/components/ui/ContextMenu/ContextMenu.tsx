'use client';

import * as ContextMenuPrimitive from '@radix-ui/react-context-menu';
import clsx from 'clsx';
import type * as React from 'react';
import '../dropdown.css';

const ContextMenu = ContextMenuPrimitive.Root;

const ContextMenuTrigger = ContextMenuPrimitive.Trigger;

const ContextMenuContent = ({ className, ...props }: React.ComponentProps<typeof ContextMenuPrimitive.Content>) => (
  <ContextMenuPrimitive.Portal>
    <ContextMenuPrimitive.Content className={clsx('orbis-dropdown-menu', className)} {...props} />
  </ContextMenuPrimitive.Portal>
);

const ContextMenuItem = ({
  className,
  inset,
  ...props
}: React.ComponentProps<typeof ContextMenuPrimitive.Item> & {
  inset?: boolean;
}) => <ContextMenuPrimitive.Item className={clsx('dropdown-item orbis-menu-item cursor-pointer', inset && 'ps-2', className)} {...props} />;

export { ContextMenu, ContextMenuTrigger, ContextMenuContent, ContextMenuItem };
