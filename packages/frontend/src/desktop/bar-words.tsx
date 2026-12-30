import { Fragment, useLayoutEffect, useRef } from 'react';
import type { Words } from './bar-context';
import { prefersReducedMotion } from './motion-setting';

export function Say({ words }: { words: Words }) {
  return words.map(({ text, quiet }, index) => (
    <Fragment key={`${index}:${quiet}`}>
      {index ? ' ' : ''}
      {quiet ? <span>{text}</span> : <b>{text}</b>}
    </Fragment>
  ));
}

/** One line whose old words leave upwards while the new ones follow. */
export function BarLine({ words, className }: { words: Words; className?: string }) {
  const line = useRef<HTMLSpanElement>(null);
  const ghosts = useRef<HTMLSpanElement>(null);
  const last = useRef<{ said: string; copy: Node }>(undefined);
  const said = words.map(({ text }) => text).join(' ');
  useLayoutEffect(() => {
    const node = line.current;
    if (!node) return;
    const before = last.current;
    last.current = { said, copy: node.cloneNode(true) };
    if (!before || before.said === said || prefersReducedMotion() || !node.animate) return;
    const ghost = before.copy as HTMLElement;
    ghosts.current?.replaceChildren(ghost);
    ghost.animate([{ opacity: 1 }, { translate: '0 -24px', opacity: 0 }], { duration: 180, easing: 'ease-in', fill: 'forwards' }).onfinish = () =>
      ghost.remove();
    node.animate([{ translate: '0 26px', opacity: 0 }, {}], {
      duration: 460,
      delay: 70,
      easing: 'cubic-bezier(.3, 1.7, .45, 1)',
      fill: 'backwards',
    });
  }, [said]);
  return (
    <span className={className}>
      <span ref={ghosts} className="bar-ghosts" aria-hidden="true" />
      <span ref={line} className="bar-line">
        <Say words={words} />
      </span>
    </span>
  );
}
