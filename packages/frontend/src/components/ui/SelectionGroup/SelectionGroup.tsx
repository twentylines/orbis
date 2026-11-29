import { useLayoutEffect, useState, type HTMLAttributes } from 'react';
import { motion } from 'framer-motion';
import clsx from 'clsx';
import { useReducedMotion } from '@/desktop/motion-preferences';
import { selectionBounds } from './selection-bounds';
import './selection-group.css';

const activeSelector = ':scope > button:is([aria-pressed="true"],[aria-selected="true"],[data-state="active"],[data-selection-active="true"])';

export function SelectionGroup({ as = 'div', className, children, ...props }: HTMLAttributes<HTMLElement> & { as?: 'div' | 'fieldset' }) {
  const [element, attach] = useState<HTMLElement | null>(null);
  const [selection, setSelection] = useState<ReturnType<typeof selectionBounds>>(null);
  const reduced = useReducedMotion();
  useLayoutEffect(() => {
    if (!element) return;
    const measure = () => {
      const selections = Array.from(element.querySelectorAll<HTMLElement>(activeSelector))
        .map((button) => button.getBoundingClientRect())
        .filter((bounds) => bounds.width > 0 && bounds.height > 0);
      const active = selections.length === 1 ? selections[0] : null;
      const style = getComputedStyle(element);
      const pixels = (value: string) => Number.parseFloat(value) || 0;
      const borderX = pixels(style.borderLeftWidth);
      const borderY = pixels(style.borderTopWidth);
      const width =
        pixels(style.width) +
        (style.boxSizing === 'border-box' ? 0 : pixels(style.paddingLeft) + pixels(style.paddingRight) + borderX + pixels(style.borderRightWidth));
      const height =
        pixels(style.height) +
        (style.boxSizing === 'border-box' ? 0 : pixels(style.paddingTop) + pixels(style.paddingBottom) + borderY + pixels(style.borderBottomWidth));
      const next = active
        ? selectionBounds(element.getBoundingClientRect(), active, {
            width,
            height,
            borderX,
            borderY,
            scrollX: element.scrollLeft,
            scrollY: element.scrollTop,
          })
        : null;
      setSelection((previous) =>
        previous && next && previous.x === next.x && previous.y === next.y && previous.width === next.width && previous.height === next.height
          ? previous
          : next,
      );
    };
    const resize = new ResizeObserver(measure);
    const observe = () => {
      resize.disconnect();
      resize.observe(element);
      for (const button of element.querySelectorAll(':scope > button')) resize.observe(button);
      measure();
    };
    observe();
    const changes = new MutationObserver((records) => {
      if (records.some((record) => record.type === 'childList' && record.target === element)) observe();
      else if (records.some((record) => record.type === 'attributes' && (record.target as Element).parentElement === element)) measure();
    });
    changes.observe(element, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['aria-selected', 'aria-pressed', 'data-state', 'data-selection-active', 'disabled'],
    });
    return () => {
      resize.disconnect();
      changes.disconnect();
    };
  }, [element]);
  const contents = (
    <>
      {selection ? (
        <span className="orbis-selection-layer" aria-hidden="true">
          <motion.span
            className="orbis-selection-background"
            initial={false}
            animate={selection}
            transition={reduced ? { duration: 0 } : { type: 'spring', stiffness: 460, damping: 35, mass: 0.8 }}
          />
        </span>
      ) : null}
      {children}
    </>
  );
  const attributes = {
    ...props,
    className: clsx('orbis-selection-group', className),
    'data-selection-ready': selection ? 'true' : undefined,
    ref: attach,
  };
  return as === 'fieldset' ? <fieldset {...attributes}>{contents}</fieldset> : <div {...attributes}>{contents}</div>;
}
