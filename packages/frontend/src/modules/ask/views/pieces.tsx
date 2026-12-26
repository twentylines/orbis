import type { Figure } from '@runtipi/common/schemas/theme/answer-format';
import type { WidgetRow } from '@runtipi/common/schemas/widgets';
import {
  IconBox,
  IconCloudDownload,
  IconCode,
  IconDatabase,
  IconFolder,
  IconFolders,
  IconHistory,
  IconHome,
  IconMovie,
  IconMusic,
  IconPhoto,
  IconQuestionMark,
  IconTrash,
  type Icon,
} from '@tabler/icons-react';
import { type CSSProperties, Fragment, type ReactNode } from 'react';
import { AppLogo } from '@/components/app-logo/app-logo';
import { WidgetPicture } from '@/modules/widgets/widget-icons';
import { keysOf, numberOf, textOf } from './view-data';

export const vars = (values: Record<`--${string}`, number | string>) => values as CSSProperties;

export function Amount({ figure: { number, unit } }: { figure: Figure }) {
  return (
    <span className="view-amount">
      {number}
      {unit ? <small>{unit === '%' ? unit : ` ${unit}`}</small> : null}
    </span>
  );
}

const folders: [RegExp, Icon][] = [
  [/trash/i, IconTrash],
  [/download/i, IconCloudDownload],
  [/container|docker/i, IconBox],
  [/dev|code|src|git/i, IconCode],
  [/photo|picture|image/i, IconPhoto],
  [/video|movie|film|media/i, IconMovie],
  [/music|audio/i, IconMusic],
  [/backup|snapshot|history/i, IconHistory],
  [/^home/i, IconHome],
  [/database|\bdb\b/i, IconDatabase],
  [/not accounted/i, IconQuestionMark],
  [/^\d+ /, IconFolders],
];
/** The logo of an app, one of the known icons, or what a folder is likely to hold. */
export function Picture({ name, title }: { name: string; title: string }) {
  if (name.includes(':')) return <AppLogo urn={name} size={28} />;
  const Folder = folders.find(([about]) => about.test(title))?.[1] ?? IconFolder;
  return (
    <span className="view-icon" aria-hidden="true">
      {name ? <WidgetPicture name={name} /> : <Folder size={18} stroke={1.9} />}
    </span>
  );
}

const specs: [RegExp, string][] = [
  [/processor|cpu|core/i, 'processor'],
  [/memory|\bram\b/i, 'memory'],
  [/graphic|gpu/i, 'game'],
  [/ssd|nvme|hdd|disk|drive|storage/i, 'disk'],
  [/network|ethernet|wi-?fi|address|port\b/i, 'network'],
  [/^world$/i, 'world'],
  [/version|release/i, 'updates'],
  [/docker|container/i, 'container'],
  [/orbis/i, 'mark:orbis'],
  [/temperature/i, 'temperature'],
  [/uptime|running for/i, 'clock'],
  [/apps/i, 'apps'],
  [/people|player|user/i, 'people'],
  [/system|\bos\b/i, 'code'],
];
export const Spec = ({ name, title }: { name: string; title: string }) => (
  <span className="view-icon" aria-hidden="true">
    <WidgetPicture name={name || (specs.find(([about]) => about.test(title))?.[1] ?? 'tasks')} />
  </span>
);

/** How much of something is in use. Only a level that needs somebody has a colour of its own. */
export function Ring({ share, size, width, label, children }: { share: number; size: number; width: number; label: string; children?: ReactNode }) {
  const circle = { cx: size / 2, cy: size / 2, r: (size - width) / 2, strokeWidth: width, pathLength: 100 };
  const level = share >= 95 ? 'error' : share >= 85 ? 'warning' : undefined;
  return (
    <span className="view-ring" role="img" aria-label={label} data-level={level} style={vars({ '--ring': `${size}px` })}>
      <svg viewBox={`0 0 ${size} ${size}`} aria-hidden="true">
        <circle {...circle} />
        {share > 0 ? (
          <circle {...circle} data-amount="" style={vars({ '--share': Math.min(100, share) })} transform={`rotate(-90 ${size / 2} ${size / 2})`} />
        ) : null}
      </svg>
      {children ? <span aria-hidden="true">{children}</span> : null}
    </span>
  );
}

export type Bar = {
  title: string;
  icon: string;
  share: number | null;
  figure: Figure;
  inner?: { share: number; words: string };
  isMissing?: boolean;
};
/** The longest first, on one common scale. */
export function Bars({ bars }: { bars: readonly Bar[] }) {
  const keys = keysOf(bars.map(({ title }) => title));
  return (
    <ul className="view-bars">
      {bars.map(({ title, icon, share, figure, inner, isMissing }, index) => (
        <li key={keys[index]} style={vars({ '--at': index })}>
          <Picture name={icon} title={title} />
          <span className="view-name">
            <b>{title}</b>
            {inner ? <small>{inner.words}</small> : null}
          </span>
          {share !== null ? (
            <span className="view-track" aria-hidden="true">
              <i
                data-missing={isMissing || undefined}
                data-rest={/^\d+ (others|smaller (folders?|categor(y|ies)))$/.test(title) || undefined}
                style={vars({ '--share': share })}
              >
                {inner ? <i style={vars({ '--share': inner.share })} /> : null}
              </i>
            </span>
          ) : null}
          <Amount figure={figure} />
        </li>
      ))}
    </ul>
  );
}

/** What it is about, with one action at the other edge. */
export function Head({ icon, title, detail, children }: { icon?: ReactNode; title: string; detail?: string; children?: ReactNode }) {
  return (
    <header className="view-head">
      {icon}
      <b>{title}</b>
      {detail ? <small>{detail}</small> : null}
      {children}
    </header>
  );
}

export const barOf = (row: WidgetRow, figure: (value: number) => Figure): Bar => ({
  title: textOf(row.title),
  icon: textOf(row.icon) || (textOf(row.title).endsWith(' others') ? 'apps' : ''),
  share: numberOf(row.share) ?? 0,
  figure: figure(numberOf(row.value) ?? 0),
});

const colour = /^#[0-9a-f]{6}$/i;
/** A colour is shown as one, everything else as it is written. */
export const Written = ({ value }: { value: string }) => (
  <Fragment>
    {colour.test(value) ? <i className="view-swatch" style={vars({ '--colour': value })} aria-hidden="true" /> : null}
    {value}
  </Fragment>
);
