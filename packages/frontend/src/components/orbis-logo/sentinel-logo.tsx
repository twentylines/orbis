/** Two interlocking orbits around a watchful eye. */
export function SentinelLogo({ size = 40 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 48 48" fill="none" aria-hidden="true">
      <g stroke="currentColor" strokeWidth="3.25" strokeLinecap="round" strokeLinejoin="round">
        <path d="M35 8a19 19 0 0 0-28 9L3 24c5 8 12 12 21 12a12 12 0 0 0 12-12" />
        <path d="M13 40a19 19 0 0 0 28-9l4-7c-5-8-12-12-21-12a12 12 0 0 0-12 12" />
      </g>
      <circle cx="24" cy="24" r="5" fill="currentColor" />
    </svg>
  );
}
