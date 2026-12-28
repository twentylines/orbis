import { useLayoutEffect, useRef, useState } from 'react';
import { appsAround, type Stop } from './lane-model';
import { LaneShot, type ShotApp } from './lane-shot';
import type { MemoryLaneController } from './use-memory-lane';

export function shotApps(stop: Stop, all: MemoryLaneController['source']['history']): ShotApp[] {
  if (stop.kind !== 'moment') return [];
  const { moment, shape } = stop;
  const own = new Map(moment.apps.map((part) => [part.urn, part]));
  const around = appsAround(moment, all?.moments ?? []);
  const apps: ShotApp[] = around.map((urn) => {
    const part = own.get(urn);
    if (!part) return { urn, state: shape.single ? 'faded' : undefined };
    if (!part.complete) return { urn, state: 'incomplete' };
    return { urn, state: shape.single ? 'saved' : undefined };
  });
  for (const urn of shape.notReached) if (!own.has(urn) && !around.includes(urn)) apps.push({ urn, state: 'ghost' });
  return shape.cutShort ? apps.map((app) => (own.has(app.urn) ? app : { ...app, state: 'ghost' })) : apps;
}

const animatedPart = (animation: Animation) => {
  const effect = animation.effect as KeyframeEffect | null;
  return `${effect?.pseudoElement ?? ''} ${(animation as CSSAnimation).animationName ?? ''}`;
};
/** A copy starts every animation again and loses what was scrolled or drawn. This puts all of it where the page has it. */
function matchPage(live: Element, copy: Element, pairs: Map<Element, Element>) {
  const playing = new Map<Element, Animation[]>();
  for (const animation of live.getAnimations?.({ subtree: true }) ?? []) {
    const target = (animation.effect as KeyframeEffect | null)?.target;
    if (target) playing.set(target, [...(playing.get(target) ?? []), animation]);
  }
  for (const animation of copy.getAnimations?.({ subtree: true }) ?? []) {
    const target = (animation.effect as KeyframeEffect | null)?.target;
    const original = target && pairs.get(target);
    const same = original && playing.get(original)?.find((entry) => animatedPart(entry) === animatedPart(animation));
    if (same) animation.currentTime = same.currentTime;
    else if (Number.isFinite(animation.effect?.getComputedTiming().endTime)) animation.finish();
  }
  const main = live.querySelector('.desktop-main');
  for (const [element, original] of pairs) {
    if (original !== main && original.scrollTop) element.scrollTop = original.scrollTop;
    if (original !== main && original.scrollLeft) element.scrollLeft = original.scrollLeft;
    if (element instanceof HTMLCanvasElement && original instanceof HTMLCanvasElement && original.width && original.height)
      element.getContext('2d')?.drawImage(original, 0, 0);
  }
}

/** The present as it is on screen, so the lane starts exactly where you were. */
export function NowShot({ lane, phone }: { lane: MemoryLaneController; phone: boolean }) {
  const host = useRef<HTMLDivElement>(null);
  const [cloned, setCloned] = useState(false);
  useLayoutEffect(() => {
    const live = document.querySelector('#root .desktop');
    const element = host.current;
    if (!live || !element) return;
    const copy = live.cloneNode(true) as HTMLElement;
    const originals = live.querySelectorAll('*');
    const pairs = new Map<Element, Element>([[copy, live]]);
    copy.querySelectorAll('*').forEach((node, at) => {
      const original = originals[at];
      if (original) pairs.set(node, original);
    });
    for (const node of copy.querySelectorAll('script, iframe, video')) node.remove();
    for (const node of copy.querySelectorAll('[id]')) node.removeAttribute('id');
    for (const node of copy.querySelectorAll('[data-ml-enter]')) node.removeAttribute('data-ml-enter');
    copy.removeAttribute('id');
    const main = document.querySelector<HTMLElement>('#root .desktop-main');
    const inner = copy.querySelector<HTMLElement>('.desktop-main');
    if (main && inner) inner.style.transform = `translateY(${-main.scrollTop}px)`;
    // The copy sits inside the lane, so it takes over what the page inherits around it and nothing from the lane.
    const around = getComputedStyle(live.parentElement ?? document.body);
    for (const name of [
      'font-family',
      'font-size',
      'line-height',
      'color',
      'letter-spacing',
      'color-scheme',
      '-webkit-font-smoothing',
      'user-select',
    ])
      element.style.setProperty(name, around.getPropertyValue(name));
    element.dataset.bsTheme = live.closest('[data-bs-theme]')?.getAttribute('data-bs-theme') ?? 'light';
    element.replaceChildren(copy);
    matchPage(live, copy, pairs);
    setCloned(true);
  }, []);
  const { source } = lane;
  return (
    <div className="ml-layer ml-now">
      <div className="ml-now-copy" ref={host} inert />
      {cloned ? null : (
        <LaneShot
          stop={{ kind: 'now' }}
          apps={source.present.map((urn) => ({ urn }))}
          phone={phone}
          line={false}
          scope={null}
          serverName={source.serverName}
          appName={source.appName}
          appIcon={source.appIcon}
        />
      )}
    </div>
  );
}
