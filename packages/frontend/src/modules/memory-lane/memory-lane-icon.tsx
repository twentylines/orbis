import { forwardRef } from 'react';
import type { Icon, IconProps } from '@tabler/icons-react';

const paths = (
  <>
    <path d="M8.5 3h7" />
    <path d="M5.5 7.25v-.25a1.5 1.5 0 0 1 1.5 -1.5h10a1.5 1.5 0 0 1 1.5 1.5v.25" />
    <path d="M3 12a2.5 2.5 0 0 1 2.5 -2.5h13a2.5 2.5 0 0 1 2.5 2.5v6a2.5 2.5 0 0 1 -2.5 2.5h-13a2.5 2.5 0 0 1 -2.5 -2.5z" />
    <path d="M12 12.4v2.85l1.9 1.15" />
  </>
);

/** Stacked moments with a clock: drawn like the Tabler icons around it. */
export const IconMemoryLane = forwardRef<SVGSVGElement, IconProps>(function IconMemoryLane(
  { size = 24, stroke = 2, color = 'currentColor', className, title, ...rest },
  ref,
) {
  return (
    // biome-ignore lint/a11y/noSvgWithoutTitle: Like the Tabler icons it is hidden unless a title is given.
    <svg
      ref={ref}
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke={color}
      strokeWidth={stroke}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={['tabler-icon', className].filter(Boolean).join(' ')}
      aria-hidden={title ? undefined : true}
      {...rest}
    >
      {title ? <title>{title}</title> : null}
      {paths}
    </svg>
  );
}) as unknown as Icon;

export function MemoryLaneTile({ size = 28, className }: { size?: number; className?: string }) {
  const width = size <= 20 ? 2.4 : size <= 32 ? 2.1 : 1.9;
  return (
    <svg className={['ml-tile', className].filter(Boolean).join(' ')} viewBox="0 0 64 64" width={size} height={size} aria-hidden="true">
      <rect width="64" height="64" rx="15" fill="var(--ml-tile, var(--desktop-action, #3d6d5e))" />
      <g
        transform="translate(12 12) scale(1.6667)"
        fill="none"
        stroke="var(--ml-tile-ink, var(--desktop-action-ink, #fff))"
        strokeWidth={width}
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        {paths}
      </g>
    </svg>
  );
}
