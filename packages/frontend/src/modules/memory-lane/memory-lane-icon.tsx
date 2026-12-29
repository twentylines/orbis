import { forwardRef } from 'react';
import type { IconProps } from '@tabler/icons-react';
import { useLook } from '@/modules/themes/active-look';

const paths = (
  <>
    <path d="M8.5 3h7" />
    <path d="M5.5 7.25v-.25a1.5 1.5 0 0 1 1.5 -1.5h10a1.5 1.5 0 0 1 1.5 1.5v.25" />
    <path d="M3 12a2.5 2.5 0 0 1 2.5 -2.5h13a2.5 2.5 0 0 1 2.5 2.5v6a2.5 2.5 0 0 1 -2.5 2.5h-13a2.5 2.5 0 0 1 -2.5 -2.5z" />
    <path d="M12 12.4v2.85l1.9 1.15" />
  </>
);

/** The last moment in front with its clock, older ones behind it. It stands on its own without a tile. */
const stack = (
  <>
    <path
      fillRule="evenodd"
      d="M6 9.4h12a3 3 0 0 1 3 3v5.6a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3v-5.6a3 3 0 0 1 3-3ZM12.8 12.6a.8.8 0 0 0-1.6 0v2.9c0 .27.14.52.36.67l1.9 1.25a.8.8 0 0 0 .88-1.34l-1.54-1.01Z"
    />
    <rect x="5.2" y="5.9" width="13.6" height="2" rx="1" opacity="0.6" />
    <rect x="7.6" y="2.6" width="8.8" height="1.9" rx="0.95" opacity="0.32" />
  </>
);

/** Stacked moments with a clock: drawn like the Tabler icons around it. */
const OutlinedMoments = forwardRef<SVGSVGElement, IconProps>(function OutlinedMoments(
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
});

/** The sign of Memory Lane. A theme keeps the outlined one, which goes with the icons it draws. */
export const IconMemoryLane = forwardRef<SVGSVGElement, IconProps>(function IconMemoryLane(props, ref) {
  const themed = Boolean(useLook()?.theme);
  if (themed) return <OutlinedMoments ref={ref} {...props} />;
  const { size = 24, color = 'currentColor', stroke: _stroke, className, title, ...rest } = props;
  return (
    // biome-ignore lint/a11y/noSvgWithoutTitle: Like the Tabler icons it is hidden unless a title is given.
    <svg
      ref={ref}
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      color={color}
      className={['tabler-icon', className].filter(Boolean).join(' ')}
      aria-hidden={title ? undefined : true}
      {...rest}
    >
      {title ? <title>{title}</title> : null}
      {stack}
    </svg>
  );
});

export function MemoryLaneTile({ size = 28, className }: { size?: number; className?: string }) {
  const themed = Boolean(useLook()?.theme);
  if (!themed)
    return (
      <svg
        className={['ml-tile', 'ml-stack', className].filter(Boolean).join(' ')}
        viewBox="0 0 24 24"
        width={size}
        height={size}
        fill="currentColor"
        aria-hidden="true"
      >
        {stack}
      </svg>
    );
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
