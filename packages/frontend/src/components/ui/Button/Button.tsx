import './Button.css';
import { Slot } from '@radix-ui/react-slot';
import { type VariantProps, cva } from 'class-variance-authority';
import clsx from 'clsx';
import type * as React from 'react';
import { Children, cloneElement, isValidElement } from 'react';
import { nameChildren } from '../parts';

const buttonVariants = cva('', {
  variants: {
    variant: {
      default: 'btn',
      ghost: 'btn btn-ghost-primary',
      outline: 'btn btn-outline-primary',
      link: 'btn-link',
    },
    intent: {
      default: '',
      primary: 'btn-primary',
      secondary: 'btn-secondary',
      success: 'btn-success',
      warning: 'btn-warning',
      danger: 'btn-danger',
      info: 'btn-info',
      dark: 'btn-dark',
      light: 'btn-light',
    },
    size: {
      default: '',
      sm: 'btn-sm',
      lg: 'btn-lg',
      icon: 'btn-icon',
    },
  },
  compoundVariants: [
    {
      intent: 'danger',
      variant: 'outline',
      className: 'btn-outline-danger',
    },
    {
      intent: 'success',
      variant: 'outline',
      className: 'btn-outline-success',
    },
    {
      intent: ['default', 'primary'],
      variant: 'outline',
      className: 'btn-outline-primary',
    },
    {
      intent: 'danger',
      variant: 'ghost',
      className: 'btn-ghost-danger',
    },
    {
      intent: 'success',
      variant: 'ghost',
      className: 'btn-ghost-success',
    },
    {
      intent: ['default', 'primary'],
      variant: 'ghost',
      className: 'btn-ghost-primary',
    },
  ],
  defaultVariants: {
    intent: 'default',
    variant: 'default',
    size: 'default',
  },
});

export interface ButtonProps extends React.ComponentProps<'button'>, VariantProps<typeof buttonVariants> {
  asChild?: boolean;
  loading?: boolean;
}

// Isolate a single icon caption for optical centering. Preserve bare text,
// rich labels and slotted elements without splitting them across flex gaps.
function buttonLabel(children: React.ReactNode) {
  if (!Array.isArray(children)) return children;
  const captions = children.filter((child) => typeof child === 'number' || (typeof child === 'string' && child.trim()));
  if (captions.length !== 1) return children;
  return Children.map(children, (child) => (child === captions[0] ? <span className="orbis-control-label">{child}</span> : child));
}

const nameContents = (children: React.ReactNode) => nameChildren(children, { part: 'button.icon' }, { part: 'button.label' });

function buttonContents(children: React.ReactNode, asChild: boolean) {
  if (!asChild) return nameContents(buttonLabel(children));
  if (!isValidElement<{ children?: React.ReactNode }>(children)) return children;
  return cloneElement(children, undefined, nameContents(children.props.children));
}

const Button = ({ className, variant, size, intent, asChild = false, disabled, loading, children, ...props }: ButtonProps) => {
  const Comp = asChild ? Slot : 'button';
  const isDisabled = disabled || loading;

  return (
    <Comp
      {...(variant === 'link' ? { part: 'link' } : { part: 'button' })}
      disabled={isDisabled}
      aria-disabled={isDisabled}
      aria-busy={loading}
      className={clsx(buttonVariants({ variant, size, intent, className }), { disabled: isDisabled, 'btn-loading': loading }, className)}
      {...props}
    >
      {variant === 'link' ? children : buttonContents(children, asChild)}
    </Comp>
  );
};

export { Button, buttonVariants };
