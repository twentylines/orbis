import { OrbisLogo, spiralArm } from '@/components/orbis-logo/orbis-logo';

/** The Orbis mark. It stands still, and light runs along its arms while an AI works. */
export function AskMark({ size, lit }: { size: number; lit: boolean }) {
  return (
    <span className="ask-mark" data-lit={lit || undefined} aria-hidden="true">
      <OrbisLogo size={size} />
      <svg width={size} height={size} viewBox="0 0 64 64" focusable="false" aria-hidden="true">
        <g fill="none" strokeWidth="3.6" strokeLinecap="round">
          {[0, 120, 240].map((angle) => (
            <path key={angle} pathLength={100} d={spiralArm} transform={`rotate(${angle} 32 32)`} />
          ))}
        </g>
        <circle cx="32" cy="32" r="3.4" />
      </svg>
    </span>
  );
}
