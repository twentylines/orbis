import { Children, cloneElement, isValidElement, type ReactNode } from 'react';

type Named = { part: string };

/** Icons are not told apart by their type: they have a size or are hidden from screen readers. */
export const nameChildren = (children: ReactNode, icon: Named, label: Named) =>
  Children.map(children, (child) => {
    if (!isValidElement<Record<string, unknown>>(child) || child.props.part) return child;
    const { type, props } = child;
    if (type === 'svg' || 'size' in props || props['aria-hidden'] === true || props['aria-hidden'] === 'true') return cloneElement(child, icon);
    return type === 'span' || type === 'strong' ? cloneElement(child, label) : child;
  });
