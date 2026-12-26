import type { Palette } from '@runtipi/common/schemas/colour-palette';
import type { CSSProperties } from 'react';
import './LookTile.css';

const paint = (palette: Palette) => Object.fromEntries(Object.entries(palette).map(([name, value]) => [`--look-${name}`, value])) as CSSProperties;

/** A small desktop with a window: 320 by 200, in the colours of the palette. */
export const LookTile = ({ palette, wallpaper }: { palette: Palette; wallpaper?: string | undefined }) => (
  <svg className="look-tile" style={paint(palette)} viewBox="0 0 320 200" aria-hidden="true">
    <rect width="320" height="200" data-is="background" />
    {wallpaper ? (
      <image href={wallpaper} width="320" height="200" preserveAspectRatio="xMidYMid slice" />
    ) : (
      <text x="16" y="48" data-is="text" fontSize="14" fontWeight="700">
        Good evening
      </text>
    )}
    <rect x="16" y="62" width="112" height="98" rx="10" data-is="surface" />
    <rect x="28" y="76" width="46" height="6" rx="3" data-is="text" />
    <rect x="28" y="92" width="72" height="5" rx="2.5" data-is="muted" />
    <rect x="28" y="104" width="58" height="5" rx="2.5" data-is="muted" />
    <rect x="28" y="116" width="66" height="5" rx="2.5" data-is="muted" />
    <rect x="86.5" y="52.5" width="217" height="107" rx="11" data-is="window" />
    <circle cx="101" cy="67" r="5" data-is="accent" />
    <text x="112" y="70.5" data-is="text" fontSize="10" fontWeight="650">
      Photos
    </text>
    <path d="M87 81.5H303" data-is="line" />
    <rect x="98" y="92" width="58" height="34" rx="7" data-is="surface" />
    <rect x="166" y="92" width="58" height="34" rx="7" data-is="surface" />
    <rect x="234" y="92" width="58" height="34" rx="7" data-is="surface" />
    <rect x="98" y="139" width="82" height="6" rx="3" data-is="muted" />
    <rect x="248" y="133" width="44" height="18" rx="6" data-is="accent" />
    <rect x="74" y="8" width="172" height="16" rx="6" data-is="surface" />
    <rect x="104" y="11" width="84" height="10" rx="4" data-is="raised" />
    <circle cx="84" cy="16" r="3" data-is="accent" />
    <rect x="198" y="14" width="38" height="4" rx="2" data-is="muted" />
    <rect x="74" y="176" width="172" height="16" rx="6" data-is="surface" />
    <rect x="77" y="179" width="38" height="10" rx="4" data-is="accent" />
    {[124, 146, 168, 190, 212].map((x) => (
      <rect key={x} x={x} y="182" width="14" height="4" rx="2" data-is="muted" />
    ))}
  </svg>
);
