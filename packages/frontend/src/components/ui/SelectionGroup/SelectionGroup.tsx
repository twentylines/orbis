import { useLayoutEffect, useRef, type HTMLAttributes } from 'react';
import clsx from 'clsx';
import { createSelectionMotion } from './selection-motion';

export function SelectionGroup({ as = 'div', className, children, ...props }: HTMLAttributes<HTMLElement> & { as?: 'div' | 'fieldset' }) {
  const group = useRef<HTMLElement | null>(null);
  const pill = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const element = group.current;
    if (!element || !pill.current) return;
    const { measure, dispose } = createSelectionMotion(element, pill.current);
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
      dispose();
    };
  }, []);
  const contents = (
    <>
      <span className="orbis-selection-layer" aria-hidden="true">
        <span ref={pill} part="choices.mark" className="orbis-selection-background" hidden />
      </span>
      {children}
    </>
  );
  const attributes = {
    ...(props.role === 'tablist'
      ? { part: 'tab.list' }
      : as === 'fieldset' || props.role === 'group' || props.role === 'radiogroup'
        ? { part: 'choices' }
        : undefined),
    ...props,
    className: clsx('orbis-selection-group', className),
    ref: (element: HTMLElement | null) => {
      group.current = element;
    },
  };
  return as === 'fieldset' ? <fieldset {...attributes}>{contents}</fieldset> : <div {...attributes}>{contents}</div>;
}
