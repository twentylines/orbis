import { daysOf, figuresIn, sizesIn } from '@runtipi/common/schemas/theme/answer-format';
import { IconAlertTriangle, IconArrowNarrowRight, IconCheck, IconCopy } from '@tabler/icons-react';
import type { ViewAction } from '@runtipi/common/schemas/template-view';
import type { WidgetRow } from '@runtipi/common/schemas/widgets';
import { type ReactNode, useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import { useWindowVisible } from '@/desktop/window-visibility';
import { copyText } from '@/lib/clipboard';
import { useMinute, useWidgetFormat } from '@/modules/widgets/widget-data';
import { WidgetPicture } from '@/modules/widgets/widget-icons';
import { Amount, barOf, Bars, Head, Picture, Ring, Spec, vars, Written } from './pieces';
import { folderName, fromNow, keysOf, numberOf, textOf, type ViewData } from './view-data';

export type KindProps = {
  title: string;
  data: ViewData;
  press: (action: ViewAction) => (() => void) | undefined;
  onReply: (text: string) => void;
};

const shownFolders = 5;
const percentUsed = figuresIn('percent', []);
const usageLabel = (percent: number) => (percent ? `${percentUsed(percent).number}% used` : 'Empty');
export function Storage({ title, data: { number, text, rows } }: KindProps) {
  const [used, total, free, missing] = [number('used') ?? 0, number('total') ?? 0, number('free') ?? 0, number('missing') ?? 0];
  const others = rows('disks');
  const all = rows().map((row) => ({
    path: textOf(row.title),
    used: numberOf(row.used) ?? 0,
    inside: textOf(row.inside),
    insideUsed: numberOf(row.insideUsed) ?? 0,
  }));
  const top = all.slice(0, all.length === shownFolders + 1 ? all.length : shownFolders);
  const rest = all.slice(top.length);
  const restUsed = rest.reduce((sum, row) => sum + row.used, 0);
  const sum = all.reduce((whole, row) => whole + row.used, 0);
  const size = sizesIn([total, free, ...top.map((row) => row.used), ...others.map((disk) => numberOf(disk.used) ?? 0)]);
  const share = (bytes: number) => {
    if (!used) return 0;
    const percent = Math.min(100, (bytes / used) * 100);
    return percent < 0.5 ? null : percent;
  };
  const full = total ? (used / total) * 100 : 0;
  const written = (bytes: number) => Object.values(size(bytes)).join(' ');
  const bars = [
    ...top.map((row) => ({
      title: folderName(row.path),
      icon: '',
      share: share(row.used),
      figure: size(row.used),
      ...(row.inside && {
        inner: { share: row.used ? (row.insideUsed / row.used) * 100 : 0, words: `${written(row.insideUsed)} in “${row.inside.split('/').at(-1)}”` },
      }),
    })),
    ...(restUsed ? [{ title: `${rest.length} others`, icon: '', share: share(restUsed), figure: size(restUsed) }] : []),
    ...(missing > used / 100 ? [{ title: 'Not accounted for', icon: '', share: share(missing), figure: size(missing), isMissing: true }] : []),
  ];
  const note = text('note') || (sum > used * 1.02 ? 'Some folders share data, so together they show more than the disk uses.' : '');
  return (
    <div className="view-card view-storage">
      <div className="view-disk">
        <Ring share={full} size={132} width={14} label={usageLabel(full)}>
          {full ? (
            <>
              <Amount figure={percentUsed(full)} />
              <small>used</small>
            </>
          ) : (
            <small>Empty</small>
          )}
        </Ring>
        <p>
          <b>{title}</b>
          <span className="view-free">
            <Amount figure={size(free)} /> free
          </span>
          <small>of {written(total)}</small>
        </p>
      </div>
      <Bars bars={bars} />
      {note ? <p className="view-note">{note}</p> : null}
      {others.length ? (
        <ul className="view-disks">
          {others.map((disk) => {
            const [name, taken, whole] = [textOf(disk.title), numberOf(disk.used) ?? 0, numberOf(disk.total) ?? 0];
            const percent = whole ? (taken / whole) * 100 : 0;
            return (
              <li key={name}>
                <Ring share={percent} size={40} width={6} label={usageLabel(percent)} />
                <span className="view-name">
                  <b>{name}</b>
                  <small>
                    {written(taken)} of {written(whole)}
                  </small>
                </span>
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}

const Mark = ({ name }: { name: string }) => (
  <span className="view-mark" aria-hidden="true">
    <WidgetPicture name={name} small />
  </span>
);

export function Ranking({ title, icon, data: { rows, text, typeOf } }: KindProps & { icon: string }) {
  const figure = figuresIn(
    typeOf('value'),
    rows().map(({ value }) => numberOf(value) ?? 0),
  );
  return (
    <div className="view-card">
      <Head icon={<Mark name={icon} />} title={title} detail={text('detail')} />
      <Bars bars={rows().map((row) => barOf(row, figure))} />
    </div>
  );
}

const words = { start: 'Start', logs: 'Show log' } as const;
const stripLogos = 12;
function Running({ data: { rows, number, text }, press }: Pick<KindProps, 'data' | 'press'>) {
  const [all, place] = [rows(), text('place')];
  const keys = keysOf(all.map((row) => textOf(row.title)));
  return (
    <div className="view-card">
      <p className="view-count">
        <b>{number('running') ?? all.length}</b> {place ? `running on ${place}` : 'running'}
      </p>
      <ul className="view-running">
        {all.map((row, index) => {
          const [urn, title] = [textOf(row.icon), textOf(row.title)];
          const open = urn.includes(':') && !place ? press({ action: 'open-app', target: urn }) : undefined;
          const inside = (
            <>
              <Picture name={urn} title={title} />
              <span className="view-name">
                <b>{title}</b>
                {row.level !== 'success' ? <small>{textOf(row.state)}</small> : row.line ? <small>{textOf(row.line)}</small> : null}
              </span>
            </>
          );
          return (
            <li key={keys[index]} style={vars({ '--at': Math.min(index, 11) })}>
              {open ? (
                <button part="button" type="button" aria-label={`Open ${title}`} onClick={open}>
                  {inside}
                </button>
              ) : (
                <span>{inside}</span>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

export function Apps({ data, press }: KindProps) {
  return data.text('only') === 'running' ? <Running data={data} press={press} /> : <States data={data} press={press} />;
}

function States({ data: { rows, number, text }, press }: Pick<KindProps, 'data' | 'press'>) {
  const [all, place] = [rows(), text('place')];
  const needsNothing = ({ level, action }: WidgetRow) => level === 'success' && !action;
  const listed = all.length === 1 ? all : all.filter((row) => !needsNothing(row));
  const fine = all.length === 1 ? [] : all.filter(needsNothing);
  const running = number('running') ?? fine.length;
  const keys = keysOf(listed.map((row) => textOf(row.title)));
  return (
    <div className="view-card">
      {listed.length ? (
        <ul className="view-apps">
          {listed.map((row, index) => {
            const [urn, action] = [textOf(row.icon), textOf(row.action) as keyof typeof words | ''];
            const run = action
              ? press({ action: action === 'start' ? 'start-app' : 'app-logs', target: urn })
              : place
                ? undefined
                : press({ action: 'open-app', target: urn });
            const label = action ? words[action] : 'Open';
            return (
              <li key={keys[index]}>
                <Picture name={urn} title={textOf(row.title)} />
                <span className="view-name">
                  <b>
                    {textOf(row.title)}
                    <span className="view-state" data-level={row.level === 'success' && action ? 'off' : textOf(row.level)}>
                      {textOf(row.state)}
                    </span>
                  </b>
                  {row.line ? <small>{textOf(row.line)}</small> : null}
                </span>
                {run ? (
                  <button
                    part="button"
                    type="button"
                    className="view-button"
                    data-yes={(action === 'start' && row.level === 'error') || undefined}
                    aria-label={`${label} ${textOf(row.title)}`}
                    onClick={run}
                  >
                    {label}
                  </button>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
      {fine.length ? (
        <div className="view-strip">
          <IconCheck size={20} stroke={2.6} aria-hidden="true" />
          <b>
            {running} running{place ? ` on ${place}` : ''}
          </b>
          <span role="img" aria-label={fine.map(({ title }) => textOf(title)).join(', ')}>
            {fine.slice(0, stripLogos).map((row) => (
              <Picture key={textOf(row.icon)} name={textOf(row.icon)} title="" />
            ))}
            {fine.length > stripLogos ? <small>+{fine.length - stripLogos}</small> : null}
          </span>
        </div>
      ) : null}
    </div>
  );
}

function Copy({ url, name }: { url: string; name: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1600);
    return () => clearTimeout(timer);
  }, [copied]);
  const copy = async () => ((await copyText(url)) ? setCopied(true) : void toast.error('The address could not be copied.'));
  return (
    <button
      part="button"
      type="button"
      className="view-copy"
      data-done={copied || undefined}
      aria-label={copied ? 'Copied' : `Copy ${name}`}
      onClick={copy}
    >
      {copied ? <IconCheck key="done" size={18} stroke={2.6} aria-hidden="true" /> : <IconCopy size={18} aria-hidden="true" />}
    </button>
  );
}
export function Addresses({ data: { rows, text } }: KindProps) {
  const app = text('app');
  const keys = keysOf(rows().map((row) => textOf(row.url)));
  return (
    <div className="view-card">
      <Head icon={app ? <Picture name={app} title="" /> : <Mark name="network" />} title={text('name')} />
      <ul className="view-addresses">
        {rows().map((row, index) => {
          const [title, url] = [textOf(row.title), textOf(row.url)];
          return (
            <li key={keys[index]}>
              <Picture name={textOf(row.icon)} title={title} />
              <span className="view-name">
                <a className="view-address" href={url} target="_blank" rel="noopener noreferrer">
                  {url.replace(/^http:\/\//, '').replace(/\/$/, '')}
                </a>
                <small>{textOf(row.line) || title}</small>
              </span>
              <Copy url={url} name={title} />
            </li>
          );
        })}
      </ul>
    </div>
  );
}

const shownDays = 14;
export function Backups({ data: { number, text, rows } }: KindProps) {
  const now = useMinute(useWindowVisible());
  const format = useWidgetFormat();
  const [last, next, used, free] = [number('last'), number('next'), number('used'), number('free')];
  const days = daysOf(rows('moments'), now, next, shownDays);
  const level = text('level');
  const missed = days.filter(({ state }) => state === 'none').length;
  const partly = days.filter(({ state }) => state === 'warning').length;
  const label = (at: number) => new Date(at).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
  const facts: [string, ReactNode, string?][] = [
    ...(next === undefined
      ? []
      : [
          [
            'Next',
            `${format(next, 'time')}, ${new Date(next).toDateString() === new Date(now).toDateString() ? 'today' : fromNow(new Date(next).setHours(0, 0, 0, 0), new Date(now).setHours(0, 0, 0, 0))}`,
          ] as [string, ReactNode],
        ]),
    ...(used === undefined ? [] : [['Size', <Amount key="size" figure={sizesIn([used])(used)} />] as [string, ReactNode]]),
    ['Kept', String(number('kept') ?? 0)],
    ...(free === undefined ? [] : [['Free', <Amount key="free" figure={sizesIn([free])(free)} />] as [string, ReactNode]]),
    ...(partly ? [['Incomplete', String(partly), 'warning'] as [string, ReactNode, string]] : []),
  ];
  return (
    <div className="view-card">
      <div className="view-health" data-level={level}>
        <span aria-hidden="true">{level === 'success' ? <IconCheck size={24} stroke={2.6} /> : <IconAlertTriangle size={24} />}</span>
        <p>
          <b>{last === undefined ? 'Never' : fromNow(last, now)}</b>
          <small>{level === 'success' ? 'Last backup' : text('line')}</small>
        </p>
      </div>
      <div className="view-days" role="img" aria-label={`Last ${shownDays} days: ${shownDays - missed} with a backup, ${missed} without`}>
        {days.map(({ at, state }, index) => (
          <span key={at} data-state={state} style={vars({ '--at': index })} />
        ))}
        <small>{label(days[0]?.at ?? now)}</small>
        <small>Today</small>
        {next === undefined ? null : <small>Next</small>}
      </div>
      <dl className="view-facts">
        {facts.map(([name, value, state]) => (
          <div key={name}>
            <dt data-state={state}>{name}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

export function Changes({ title, data: { rows, text }, press, onReply }: KindProps) {
  const reply = text('reply');
  const keys = keysOf(rows().map((row) => textOf(row.title)));
  const run = text('action') === 'update' ? press({ action: 'update-all-apps' }) : reply ? () => onReply(reply) : undefined;
  return (
    <div className="view-card">
      <Head title={title}>
        {run ? (
          <button part="button" type="button" className="view-button" data-yes={text('action') ? '' : undefined} onClick={run}>
            {text('button')}
          </button>
        ) : null}
      </Head>
      <ul className="view-changes">
        {rows().map((row, index) => (
          <li key={keys[index]}>
            {row.icon ? <Picture name={textOf(row.icon)} title="" /> : null}
            <b className="view-name">{textOf(row.title)}</b>
            <span>
              {row.before ? (
                <>
                  <del>
                    <Written value={textOf(row.before)} />
                  </del>
                  <IconArrowNarrowRight size={18} aria-label="to" />
                </>
              ) : null}
              <ins>
                <Written value={textOf(row.after)} />
              </ins>
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function Facts({ title, data: { rows } }: KindProps) {
  return (
    <div className="view-card">
      <Head title={title} />
      <Specs rows={rows()} />
    </div>
  );
}

/** Texts and numbers in the size of text. Only one number of a view may be large. */
const Specs = ({ rows }: { rows: readonly WidgetRow[] }) => {
  const keys = keysOf(rows.map((row) => textOf(row.title)));
  return (
    <ul className="view-specs">
      {rows.map((row, index) => {
        const [title, share, unit] = [textOf(row.title), numberOf(row.share), textOf(row.unit)];
        return (
          <li key={keys[index]} data-long={textOf(row.value).length > 16 || undefined}>
            {share === undefined ? (
              <Spec name={textOf(row.icon)} title={title} />
            ) : (
              <Ring share={share} size={28} width={4} label={`${Math.round(share)}%`} />
            )}
            <span className="view-name">
              <small>{title}</small>
              <b>
                {textOf(row.value)}
                {unit === '%' ? unit : unit && ` ${unit}`}
                {row.line ? <small> {textOf(row.line)}</small> : null}
              </b>
            </span>
          </li>
        );
      })}
    </ul>
  );
};

const uses = { cpu: 'Processor', memory: 'Memory', disk: 'Disk' };
export function Server({ data: { rows, text, number }, press }: KindProps) {
  const [name, url, latency, level] = [text('name'), text('url'), number('latency'), text('level')];
  const monitor = url ? undefined : press({ action: 'open-page', target: 'monitor' });
  const read = (Object.keys(uses) as (keyof typeof uses)[]).flatMap((part) => {
    const share = number(part);
    return share === undefined ? [] : [{ label: uses[part], share }];
  });
  return (
    <div className="view-card view-server">
      <header className="view-who">
        <span className="view-round" aria-hidden="true">
          <WidgetPicture name="server" />
        </span>
        <span className="view-name">
          <b>
            {name}
            <span className="view-state" data-level={level}>
              {text('state')}
            </span>
          </b>
          <small>
            {[text('model'), text('address'), latency === undefined ? '' : `${latency} ms`].filter(Boolean).map((one) => (
              <span key={one}>{one}</span>
            ))}
          </small>
        </span>
        {url && level === 'success' ? (
          <a part="button" className="view-button" data-yes="" href={url} target="_blank" rel="noopener noreferrer" aria-label={`Open ${name}`}>
            Open
          </a>
        ) : monitor ? (
          <button part="button" type="button" className="view-button" data-yes="" onClick={monitor}>
            Open Monitor
          </button>
        ) : null}
      </header>
      {read.length ? (
        <ul className="view-uses">
          {read.map(({ label, share }) => (
            <li key={label}>
              <Ring share={share} size={56} width={6} label={`${label} ${Math.round(share)}%`}>
                <Amount figure={{ number: String(Math.round(share)), unit: '%' }} />
              </Ring>
              <span>{label}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {rows().length ? <Specs rows={rows()} /> : null}
    </div>
  );
}
