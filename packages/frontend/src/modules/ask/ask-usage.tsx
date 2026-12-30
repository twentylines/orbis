import type { AssistantLimit, AssistantProgram } from '@runtipi/common/schemas/assistant';
import type { CSSProperties } from 'react';
import { useDesktopPreferences } from '@/desktop/preferences';
import { ProviderMark } from '@/modules/widgets/provider-mark';

const day = 24 * 60;

/** The tightest limit of each kind that holds for this model. One that has started again since says nothing about now. */
export function limitsFor(limits: readonly AssistantLimit[], model: string, now: number) {
  const holds = (one: AssistantLimit) => !one.model || model.toLowerCase().startsWith(one.model.toLowerCase());
  const open = limits.filter((one) => one.resetsAt * 1000 > now && holds(one)).sort((one, other) => one.left - other.left);
  return [open.find(({ minutes }) => minutes <= day), open.find(({ minutes }) => minutes > day)].filter((one) => one !== undefined);
}

const lengthOf = ({ minutes }: Pick<AssistantLimit, 'minutes'>) => {
  if (minutes === 7 * day) return 'Week';
  const [count, unit] = minutes > day ? [minutes / day, 'days'] : [minutes / 60, 'hours'];
  return `${Math.round(count)} ${unit}`;
};

export function resetOf(at: number, now: number, hour12: boolean) {
  const then = new Date(at * 1000);
  const write = (parts: Intl.DateTimeFormatOptions) => then.toLocaleString('en-GB', parts);
  const time = write({ hour: hour12 ? 'numeric' : '2-digit', minute: '2-digit', hour12 });
  if (then.toDateString() === new Date(now).toDateString()) return `Resets ${time}`;
  const isNear = then.getTime() - now < 6 * day * 60_000;
  return `Resets ${isNear ? `${write({ weekday: 'short' })} ${time}` : write({ day: 'numeric', month: 'short' })}`;
}

const waiting = [{ minutes: 300 }, { minutes: 7 * day }];

/** Without `limits` the program is still being asked. */
export function AskUsage({ program, limits }: { program: AssistantProgram; limits: AssistantLimit[] | undefined }) {
  const hour12 = useDesktopPreferences().preferences.appearance.timeFormat === '12h';
  const now = Date.now();
  return (
    <section className="ask-usage" aria-label={`${program.name} usage`} aria-busy={!limits}>
      <ProviderMark program={program.id} size={18} />
      <div>
        {(limits ?? waiting).map((one: Pick<AssistantLimit, 'minutes'> & Partial<AssistantLimit>, index) => {
          const left = one.left === undefined ? undefined : Math.floor(one.left);
          return (
            <div
              // biome-ignore lint/suspicious/noArrayIndexKey: The dots of a place light up in it, whichever limit it shows.
              key={index}
              className="ask-usage-limit"
              data-low={(left !== undefined && left <= 10) || undefined}
              style={{ '--ask-lit': (left ?? 0) / 100 } as CSSProperties}
            >
              <span>{one.model ? `${lengthOf(one)}, ${one.model}` : lengthOf(one)}</span>
              <b>{left === undefined ? '' : `${left}% left`}</b>
              <i aria-hidden="true" />
              <small>{one.resetsAt === undefined ? '' : resetOf(one.resetsAt, now, hour12)}</small>
            </div>
          );
        })}
      </div>
    </section>
  );
}
