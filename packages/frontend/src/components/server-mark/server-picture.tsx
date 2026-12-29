import type { ServerColour, ServerPicture as Device } from '@runtipi/common/schemas/cluster';
import type { CSSProperties, ReactNode } from 'react';

const paints: Record<ServerColour, [main: string, dark: string, light: string]> = {
  slate: ['#8492a6', '#58667a', '#c6d0dc'],
  blue: ['#4b8cf5', '#2a5fc2', '#b0cfff'],
  teal: ['#1fb0a4', '#0f766e', '#9ceae2'],
  green: ['#48b064', '#2a7c42', '#b1e8c0'],
  amber: ['#ecb02c', '#b47c0c', '#ffe5a6'],
  orange: ['#f07c38', '#b85012', '#ffcbaa'],
  rose: ['#ea5a7e', '#b03156', '#ffbccd'],
  violet: ['#8d6bf0', '#5f3dbe', '#d2c3ff'],
};
export const paintOf = (colour: ServerColour) => paints[colour][0];

const main = 'var(--mark-main)';
const dark = 'var(--mark-dark)';
const light = 'var(--mark-light)';
const deep = '#111922';
const screen = '#1b2733';

const rack = (y: number) => (
  <>
    <rect x="2" y={y} width="44" height="11" rx="3" fill={main} />
    <rect x="6.5" y={y + 4} width="15" height="3" rx="1.5" fill={dark} />
    <circle cx="34.5" cy={y + 5.5} r="1.7" fill={light} />
    <circle cx="40" cy={y + 5.5} r="1.7" fill={light} />
  </>
);
const bay = (x: number) => (
  <>
    <rect x={x} y="12" width="7" height="22" rx="2" fill={dark} />
    <rect x={x + 2} y="15" width="3" height="6" rx="1.5" fill={light} />
  </>
);
const pins = [14, 19, 24, 29, 34];

const drawings: Record<Device, ReactNode> = {
  server: (
    <>
      {rack(5)}
      {rack(18.5)}
      {rack(32)}
    </>
  ),
  tower: (
    <>
      <rect x="12" y="3" width="24" height="42" rx="4.5" fill={main} />
      <rect x="16" y="8" width="16" height="4" rx="1.6" fill={dark} />
      <rect x="16" y="14.5" width="16" height="4" rx="1.6" fill={dark} />
      <circle cx="24" cy="33" r="6.5" fill={dark} />
      <circle cx="24" cy="33" r="2.6" fill={light} />
    </>
  ),
  mini: (
    <>
      <rect x="3" y="15" width="42" height="18" rx="6" fill={main} />
      <rect x="9" y="33" width="30" height="3" rx="1.5" fill={dark} />
      <rect x="9" y="22" width="4" height="6" rx="1.4" fill={dark} />
      <rect x="16" y="22" width="4" height="6" rx="1.4" fill={dark} />
      <circle cx="24.5" cy="25" r="1.8" fill={dark} />
      <circle cx="37.5" cy="25" r="2.2" fill={light} />
    </>
  ),
  nas: (
    <>
      <rect x="5" y="5" width="38" height="37" rx="5" fill={main} />
      {bay(9.5)}
      {bay(18.5)}
      {bay(27.5)}
      <circle cx="38.8" cy="14" r="1.6" fill={light} />
      <circle cx="38.8" cy="19.5" r="1.6" fill={light} />
      <rect x="9" y="42" width="7" height="3" rx="1.2" fill={dark} />
      <rect x="32" y="42" width="7" height="3" rx="1.2" fill={dark} />
    </>
  ),
  laptop: (
    <>
      <rect x="7" y="8" width="34" height="25" rx="3.5" fill={main} />
      <rect x="10" y="11" width="28" height="19" rx="1.5" fill={screen} />
      <path d="M10 28.5v-3l8-7 7.5 6 4.5-3.5 8 6v1.5A1.5 1.5 0 0 1 36.5 30h-25a1.5 1.5 0 0 1-1.5-1.5Z" fill={dark} />
      <circle cx="31.5" cy="16" r="2.2" fill={light} />
      <path d="M2 35h44a5 5 0 0 1-5 5H7a5 5 0 0 1-5-5Z" fill={main} />
      <path d="M19 35h10l-.8 1.6a.8.8 0 0 1-.7.4h-7a.8.8 0 0 1-.7-.4Z" fill={dark} />
    </>
  ),
  desktop: (
    <>
      <path d="M19 34h10l1.5 7h-13Z" fill={dark} />
      <rect x="13" y="40.5" width="22" height="3.5" rx="1.75" fill={main} />
      <rect x="3" y="5" width="42" height="30" rx="4" fill={main} />
      <rect x="6.5" y="8.5" width="35" height="23" rx="1.6" fill={screen} />
      <path d="M6.5 30v-3l10-8.5 9 7.5 5.5-4.5 10.5 8v.4a1.6 1.6 0 0 1-1.6 1.6H8.1A1.6 1.6 0 0 1 6.5 30Z" fill={dark} />
      <circle cx="33.5" cy="14.5" r="2.6" fill={light} />
    </>
  ),
  board: (
    <>
      <rect x="3" y="9" width="42" height="30" rx="4" fill={main} />
      {pins.map((x) => (
        <rect key={x} x={x - 6} y="12" width="2.6" height="2.6" rx=".7" fill={light} />
      ))}
      <rect x="14" y="19" width="13" height="13" rx="2" fill={deep} />
      <rect x="17.5" y="22.5" width="6" height="6" rx="1" fill={dark} />
      <rect x="35" y="13" width="13" height="7" rx="1.4" fill={light} />
      <rect x="35" y="23" width="13" height="7" rx="1.4" fill={light} />
      <circle cx="8" cy="34.5" r="1.7" fill={dark} />
      <circle cx="31" cy="34.5" r="1.7" fill={dark} />
    </>
  ),
  router: (
    <>
      <rect x="9" y="7" width="3.6" height="20" rx="1.8" fill={dark} />
      <rect x="35.4" y="7" width="3.6" height="20" rx="1.8" fill={dark} />
      <path d="M17.2 17.4a9.8 9.8 0 0 1 13.6 0M20.4 21.2a5.2 5.2 0 0 1 7.2 0" fill="none" stroke={light} strokeWidth="2.6" strokeLinecap="round" />
      <rect x="3" y="26" width="42" height="14" rx="4.5" fill={main} />
      <circle cx="11" cy="33" r="1.8" fill={light} />
      <circle cx="17" cy="33" r="1.8" fill={light} />
      <circle cx="23" cy="33" r="1.8" fill={light} />
      <rect x="31" y="31.4" width="9" height="3.2" rx="1.6" fill={dark} />
    </>
  ),
  console: (
    <>
      <path
        d="M14 12h20c6.5 0 9.6 5.6 11 14.2 1 6.2-.6 11.3-4.8 11.3-3.6 0-5.4-3-7.6-6.5H15.4c-2.2 3.5-4 6.5-7.6 6.5C3.6 37.5 2 32.4 3 26.2 4.4 17.6 7.5 12 14 12Z"
        fill={main}
      />
      <path d="M14.6 17h3v3.400H21v3h-3.400v3.400h-3v-3.400h-3.400v-3h3.400Z" fill={dark} />
      <circle cx="33" cy="18.2" r="2" fill={light} />
      <circle cx="33" cy="25.8" r="2" fill={light} />
      <circle cx="29.2" cy="22" r="2" fill={light} />
      <circle cx="36.8" cy="22" r="2" fill={light} />
    </>
  ),
  phone: (
    <>
      <rect x="12.5" y="3" width="23" height="42" rx="5" fill={main} />
      <rect x="15.5" y="6" width="17" height="36" rx="2.5" fill={screen} />
      <path d="M15.5 39.500v-5l6-6 5 4.5 3-2.5 3 2.500v6.500a2.5 2.5 0 0 1-2.5 2.500H18a2.5 2.5 0 0 1-2.5-2.500Z" fill={dark} />
      <rect x="21" y="8.5" width="6" height="2" rx="1" fill={main} />
      <circle cx="27.5" cy="19" r="2.4" fill={light} />
    </>
  ),
  cloud: (
    <>
      <path d="M13 40a10 10 0 0 1-1.6-19.900A13 13 0 0 1 36.3 18 11 11 0 0 1 35 40Z" fill={main} />
      <path d="M11.4 20.100A13 13 0 0 1 28 9.600a13 13 0 0 0-9 11.2 10 10 0 0 0-7.6-.7Z" fill={light} />
      <rect x="15" y="29" width="18" height="4" rx="2" fill={dark} />
    </>
  ),
  home: (
    <>
      <path d="M8 21h32v18.500a4.5 4.5 0 0 1-4.5 4.500h-23A4.5 4.5 0 0 1 8 39.500Z" fill={main} />
      <path d="M21.4 5.200a4 4 0 0 1 5.2 0l17.6 15a2.6 2.6 0 0 1-1.7 4.600h-37a2.6 2.6 0 0 1-1.7-4.600Z" fill={dark} />
      <path d="M19 44V33.500a3 3 0 0 1 3-3h4a3 3 0 0 1 3 3V44Z" fill={light} />
    </>
  ),
};

export function ServerPicture({ device, colour }: { device: Device; colour: ServerColour }) {
  const [base, shade, tint] = paints[colour];
  return (
    <svg viewBox="0 0 48 48" aria-hidden="true" style={{ '--mark-main': base, '--mark-dark': shade, '--mark-light': tint } as CSSProperties}>
      {drawings[device]}
    </svg>
  );
}
