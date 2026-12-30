import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type RefObject } from 'react';
import type { DesktopWindowBounds } from '@runtipi/common/schemas';
import type { WindowArea } from './window-geometry';
import { initialAppBounds, restoreAppBounds } from './app-opening';
import {
  appSnapTarget,
  clampAppBounds,
  resizeAppBounds,
  splitAppBounds,
  type AppWindowMode,
  type ResizeEdge,
  type SmallestWindow,
} from './app-window-layout';

type Gesture = {
  kind: 'move' | 'resize';
  edge: ResizeEdge;
  bounds: DesktopWindowBounds;
  changed?: boolean;
  pointer?: { id: number; x: number; y: number; holder: HTMLElement };
  translation?: HTMLElement;
};

type SnapTarget = Exclude<AppWindowMode, 'floating'> | null;

export function useAppWindowGeometry({
  area,
  mode,
  ratio,
  saved,
  categories,
  canSnap = true,
  minimum,
  moveTarget,
  save,
  place,
  onDetachChange,
}: {
  area: WindowArea;
  mode: AppWindowMode;
  ratio: number;
  saved?: DesktopWindowBounds;
  categories?: string[];
  canSnap?: boolean;
  minimum?: SmallestWindow | undefined;
  moveTarget: RefObject<HTMLElement | null>;
  save: (bounds: DesktopWindowBounds) => void;
  place: (mode: AppWindowMode) => void;
  onDetachChange: (detached: boolean) => void;
}) {
  const [floating, setFloating] = useState(() =>
    saved && minimum ? clampAppBounds(saved, area, minimum) : initialAppBounds(area, saved, categories),
  );
  const [draft, setDraft] = useState<DesktopWindowBounds | null>(null);
  const [gestureKind, setGestureKind] = useState<Gesture['kind'] | null>(null);
  const [preview, setPreview] = useState<SnapTarget>(null);
  const gesture = useRef<Gesture | null>(null);
  const latest = useRef<DesktopWindowBounds | null>(null);
  const target = useRef<SnapTarget>(null);
  const pending = useRef(0);
  const translatedElement = useRef<HTMLElement | null>(null);
  const detached = useRef(false);
  const detachChanged = useRef(onDetachChange);
  detachChanged.current = onDetachChange;
  const placed = mode === 'floating' ? clampAppBounds(floating, area, minimum) : mode === 'maximized' ? area : splitAppBounds(mode, area, ratio);
  const bounds = draft ?? placed;
  const clearTranslation = useCallback(() => {
    translatedElement.current?.style.removeProperty('translate');
    translatedElement.current = null;
  }, []);
  const cancel = useCallback(
    (keepTranslation = false) => {
      cancelAnimationFrame(pending.current);
      pending.current = 0;
      const held = gesture.current?.pointer;
      gesture.current = null;
      // While the pointer is held, the browser keeps showing the cursor of the edge.
      if (held?.holder.hasPointerCapture?.(held.id)) held.holder.releasePointerCapture(held.id);
      latest.current = null;
      target.current = null;
      if (!keepTranslation) clearTranslation();
      setDraft(null);
      setGestureKind(null);
      setPreview(null);
      if (detached.current) {
        detached.current = false;
        detachChanged.current(false);
      }
    },
    [clearTranslation],
  );
  useLayoutEffect(() => {
    if (gestureKind === null) clearTranslation();
  }, [gestureKind, clearTranslation]);
  const constraint = useRef({ area, mode });
  useLayoutEffect(() => {
    if (constraint.current.area !== area || constraint.current.mode !== mode) cancel();
    constraint.current = { area, mode };
  }, [area, mode, cancel]);
  useEffect(
    () => () => {
      cancelAnimationFrame(pending.current);
      clearTranslation();
      if (detached.current) {
        detached.current = false;
        detachChanged.current(false);
      }
    },
    [clearTranslation],
  );
  const finish = (commit: boolean) => {
    if (commit && gesture.current?.changed && latest.current) {
      const next = latest.current;
      setFloating(next);
      save(next);
      place(target.current ?? 'floating');
      // The next layout commit applies final bounds before clearing the drag offset.
      cancel(true);
    } else {
      cancel();
    }
  };
  const change = (next: DesktopWindowBounds, nextTarget: SnapTarget = null) => {
    if (gesture.current?.kind === 'move' && mode !== 'floating' && !detached.current) {
      detached.current = true;
      detachChanged.current(true);
    }
    if (gesture.current) gesture.current.changed = true;
    const clamped = clampAppBounds(next, area, minimum);
    const previous = latest.current;
    if (
      target.current === nextTarget &&
      previous?.x === clamped.x &&
      previous.y === clamped.y &&
      previous.width === clamped.width &&
      previous.height === clamped.height
    )
      return;
    latest.current = clamped;
    target.current = nextTarget;
    if (!pending.current)
      pending.current = requestAnimationFrame(() => {
        pending.current = 0;
        const active = gesture.current;
        const nextBounds = latest.current;
        if (active?.translation && nextBounds) {
          const x = nextBounds.x - active.bounds.x;
          const y = nextBounds.y - active.bounds.y;
          active.translation.style.translate = `${x}px ${y}px`;
          translatedElement.current = active.translation;
        } else {
          setDraft(nextBounds);
        }
        setPreview(target.current);
      });
  };
  const begin = (kind: Gesture['kind'], edge: ResizeEdge = 'se') => {
    gesture.current = { kind, edge, bounds };
    latest.current = bounds;
    setGestureKind(kind);
  };
  const pointer = (kind: Gesture['kind'], edge: ResizeEdge = 'se') => ({
    onPointerDown: (event: PointerEvent<HTMLElement>) => {
      if (event.button !== 0 || (kind === 'move' && (event.target as HTMLElement).closest('button,a,input,select,[role=menuitem],[role=menu]')))
        return;
      event.preventDefault();
      event.currentTarget.focus({ preventScroll: true });
      event.currentTarget.setPointerCapture(event.pointerId);
      begin(kind, edge);
      if (gesture.current) {
        // Pull a snapped window beneath the pointer without jumping to its saved position.
        if (kind === 'move' && mode !== 'floating') {
          const restored = restoreAppBounds(area, floating, categories);
          const fraction = Math.max(0, Math.min(1, (event.clientX - bounds.x) / bounds.width));
          gesture.current.bounds = clampAppBounds({ ...restored, x: event.clientX - restored.width * fraction, y: bounds.y }, area);
        }
        gesture.current.pointer = { id: event.pointerId, x: event.clientX, y: event.clientY, holder: event.currentTarget };
        if (kind === 'move' && mode === 'floating' && globalThis.CSS?.supports('translate', '1px 1px')) {
          gesture.current.translation = moveTarget.current ?? undefined;
        }
      }
    },
    onPointerMove: (event: PointerEvent<HTMLElement>) => {
      const active = gesture.current;
      if (!active?.pointer || active.pointer.id !== event.pointerId) return;
      const dx = event.clientX - active.pointer.x;
      const dy = event.clientY - active.pointer.y;
      if (!active.changed && dx === 0 && dy === 0) return;
      const next =
        active.kind === 'move'
          ? { ...active.bounds, x: active.bounds.x + dx, y: active.bounds.y + dy }
          : resizeAppBounds(active.bounds, active.edge, dx, dy, area, minimum);
      change(next, canSnap && active.kind === 'move' ? appSnapTarget(next, { x: dx, y: dy }, area) : null);
    },
    onPointerUp: (event: PointerEvent<HTMLElement>) => {
      if (gesture.current?.pointer?.id !== event.pointerId) return;
      finish(true);
    },
    onPointerCancel: () => finish(false),
    onLostPointerCapture: () => {
      if (gesture.current?.pointer) finish(false);
    },
  });
  const keyboard = (event: KeyboardEvent) => {
    const active = gesture.current;
    if (!active) return;
    if (event.key === 'Escape' || (event.key === 'Enter' && !active.pointer)) {
      event.preventDefault();
      event.stopPropagation();
      finish(event.key === 'Enter');
      return;
    }
    if (active.pointer) return;
    const direction = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key];
    if (!direction) return;
    event.preventDefault();
    const step = event.shiftKey ? 1 : 10;
    const dx = (direction[0] ?? 0) * step;
    const dy = (direction[1] ?? 0) * step;
    const before = latest.current ?? active.bounds;
    change(active.kind === 'move' ? { ...before, x: before.x + dx, y: before.y + dy } : resizeAppBounds(before, active.edge, dx, dy, area, minimum));
  };
  return {
    bounds,
    preview,
    gestureKind,
    pulledLoose: mode !== 'floating' && gestureKind === 'move' && draft !== null,
    keyboard,
    beginKeyboard: begin,
    restoreFloating: () => {
      const next = restoreAppBounds(area, floating, categories);
      if (next.width !== floating.width || next.height !== floating.height || next.x !== floating.x || next.y !== floating.y) {
        setFloating(next);
        save(next);
      }
    },
    cancel,
    put: (next: DesktopWindowBounds) => {
      setFloating(next);
      save(next);
    },
    move: pointer('move'),
    resize: (edge: ResizeEdge) => pointer('resize', edge),
  };
}
