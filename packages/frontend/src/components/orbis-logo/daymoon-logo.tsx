/** The Daymoon Engine: day and moon in one disc, with rays on one side and an orbit on the other. */
export function DaymoonLogo({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 48 48" fill="none" aria-hidden="true">
      <g stroke="currentColor" strokeWidth="3.25" strokeLinecap="round">
        <circle cx="24" cy="24" r="10.5" />
        <path d="M12.33 35.67l-2.83 2.83M7.5 24h-4M12.33 12.33l-2.83-2.83M24 3.5a20.5 20.5 0 0 1 0 41" />
      </g>
      <path d="M24 13.5a10.5 10.5 0 0 1 0 21Z" fill="currentColor" />
    </svg>
  );
}
