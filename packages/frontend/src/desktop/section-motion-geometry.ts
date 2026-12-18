export type SectionBounds = { left: number; top: number; width: number; height: number };

export const sectionMotionTiming = { surface: 500, travel: 360 } as const;
export const sectionTravelEasing = 'cubic-bezier(.2, .78, .22, 1)';

export function sectionTravel(direction: number, width: number, glass = false): Keyframe[] {
  const distance = direction * Math.min(glass ? 20 : 14, width * 0.032);
  // A transform on Home would make the viewport-fixed wallpaper relative to
  // the moving view, then jump back to the viewport at the end of travel.
  if (glass) return [{ left: `${distance}px` }, { left: '0px' }];
  // Fading the whole content tree also fades the fills of every nested card.
  return [{ transform: `translate3d(${distance}px, 0, 0)` }, { transform: 'translate3d(0, 0, 0)' }];
}

export const dockMotionDuration = 540;
export const sectionMotionEasing = 'cubic-bezier(.32, .08, .24, 1)';

export function visibleSectionBounds(bounds: SectionBounds, viewportHeight: number): SectionBounds {
  const top = Math.max(0, bounds.top);
  const available = Math.max(1, viewportHeight - top);
  return { ...bounds, top, height: Math.min(bounds.height, available) };
}

export function sectionDirection(from: number, to: number, action: string, previousIndex?: number, nextIndex?: number) {
  if (action === 'POP' && Number.isFinite(previousIndex) && Number.isFinite(nextIndex) && previousIndex !== nextIndex) {
    return (nextIndex as number) > (previousIndex as number) ? 1 : -1;
  }
  return to >= from ? 1 : -1;
}
