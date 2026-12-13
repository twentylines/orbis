import { useEffect, useRef, useState } from 'react';

type Props = {
  fetchNextPage: () => void;
  hasNextPage: boolean;
  isFetching: boolean;
  scope: string;
};

function scrollingPane(node: HTMLElement) {
  for (let parent = node.parentElement; parent && parent !== document.body && parent !== document.documentElement; parent = parent.parentElement) {
    if (parent.scrollHeight > parent.clientHeight + 1 && /^(auto|scroll|overlay)$/.test(getComputedStyle(parent).overflowY)) return parent;
  }
  return null;
}

export function useInfiniteScroll({ fetchNextPage, hasNextPage, isFetching, scope }: Props) {
  const [lastNode, lastElementRef] = useState<HTMLDivElement | null>(null);
  const prefetchedScope = useRef<string | null>(null);

  useEffect(() => {
    if (!lastNode || !hasNextPage || isFetching) return;
    let frame = 0;
    let requested = false;
    const scrollPositions = new WeakMap<EventTarget, number>();
    const initialPane = scrollingPane(lastNode);
    scrollPositions.set(initialPane ?? document, initialPane?.scrollTop ?? window.scrollY);

    const check = (down: boolean) => {
      if (requested || lastNode.getClientRects().length === 0) return;
      const pane = scrollingPane(lastNode);
      const height = pane?.clientHeight ?? window.innerHeight;
      const bottom = Math.min(pane?.getBoundingClientRect().bottom ?? window.innerHeight, window.innerHeight);
      const ahead = Math.max(640, Math.min(1600, height * 2));
      if (!(down && prefetchedScope.current !== scope) && lastNode.getBoundingClientRect().top > bottom + ahead) return;
      requested = true;
      prefetchedScope.current = scope;
      fetchNextPage();
    };
    let scrollingDown = false;
    const schedule = (down = false) => {
      scrollingDown ||= down;
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        check(scrollingDown);
        scrollingDown = false;
      });
    };
    const onScroll = (event: Event) => {
      const target = event.target;
      if (target !== document && !(target instanceof HTMLElement && target.contains(lastNode))) return;
      const position = target instanceof HTMLElement ? target.scrollTop : window.scrollY;
      const previous = scrollPositions.get(target) ?? 0;
      scrollPositions.set(target, position);
      if (position > previous) schedule(true);
    };
    const onResize = () => schedule();
    document.addEventListener('scroll', onScroll, { capture: true, passive: true });
    window.addEventListener('resize', onResize);
    schedule();
    return () => {
      document.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onResize);
      cancelAnimationFrame(frame);
    };
  }, [lastNode, fetchNextPage, hasNextPage, isFetching, scope]);

  return { lastElementRef };
}
