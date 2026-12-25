import { Children, cloneElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { WrapWords } from '@/components/wrap-words/wrap-words';

type Named = { part: string };

/** Icons are not told apart by their type: they have a size or are hidden from screen readers. */
export const nameChildren = (children: ReactNode, icon: Named, label: Named) =>
  Children.map(children, (child) => {
    if (!isValidElement<Record<string, unknown>>(child) || child.props.part) return child;
    const { type, props } = child;
    if (type === 'svg' || 'size' in props || props['aria-hidden'] === true || props['aria-hidden'] === 'true') return cloneElement(child, icon);
    return type === 'span' || type === 'strong' ? cloneElement(child, label) : child;
  });

const inline = new Set<unknown>(['span', 'strong', 'em', 'b', 'code', 'br', 'time', WrapWords]);
const isText = (child: ReactNode): boolean =>
  typeof child === 'string' ||
  typeof child === 'number' ||
  (isValidElement<{ role?: string; children?: ReactNode }>(child) && inline.has(child.type) && !child.props.role && onlyText(child.props.children));
export const onlyText = (children: ReactNode) => Children.toArray(children).every(isText);

export const isParagraph = (child: ReactNode): child is ReactElement<{ children?: ReactNode }> =>
  isValidElement<{ role?: string; part?: string; children?: ReactNode }>(child) &&
  (child.type === 'p' || child.type === 'div') &&
  !child.props.role &&
  !child.props.part &&
  onlyText(child.props.children);

/** Names the paragraphs. Fields, lists and messages between them keep their own names, so hiding the text hides nothing else. */
export const nameText = (children: ReactNode, text: Named) =>
  Children.map(children, (child) => (isParagraph(child) ? cloneElement(child as ReactElement, text) : child));

/** The names inside a menu entry that is a link of its own. */
export const nameInside = (children: ReactNode, icon: Named, label: Named) =>
  isValidElement<{ children?: ReactNode }>(children)
    ? cloneElement(children as ReactElement<{ children?: ReactNode }>, undefined, nameChildren(children.props.children, icon, label))
    : children;
