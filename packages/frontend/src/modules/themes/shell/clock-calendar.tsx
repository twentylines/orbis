import { IconChevronLeft, IconChevronRight } from '@tabler/icons-react';
import { useRef, useState, type ReactNode } from 'react';
import { Button } from '@/components/ui/Button';
import { useMinute } from '@/modules/widgets/widget-data';
import { useBarMenu } from './use-bar-menu';

type Week = { firstDay: number };
/** 1 is Monday and 7 is Sunday, as the language of the browser has it. */
export function firstWeekday(language: string) {
  const locale = new Intl.Locale(language) as Intl.Locale & { getWeekInfo?: () => Week; weekInfo?: Week };
  return (locale.getWeekInfo?.() ?? locale.weekInfo)?.firstDay ?? 1;
}
/** Six weeks, so that the calendar keeps its height from month to month. */
export function monthWeeks(year: number, month: number, firstDay: number) {
  const before = (new Date(year, month, 1).getDay() - firstDay + 7) % 7;
  return Array.from({ length: 6 }, (_, week) => Array.from({ length: 7 }, (_, day) => new Date(year, month, 1 - before + week * 7 + day)));
}

function Calendar({ trigger, close }: { trigger: React.RefObject<HTMLButtonElement | null>; close: () => void }) {
  const panel = useRef<HTMLDivElement>(null);
  const place = useBarMenu(panel, trigger, 'button', close);
  const now = new Date(useMinute(true));
  const [shift, setShift] = useState(0);
  const language = navigator.language;
  const shown = new Date(now.getFullYear(), now.getMonth() + shift, 1);
  const weeks = monthWeeks(shown.getFullYear(), shown.getMonth(), firstWeekday(language));
  const say = (format: Intl.DateTimeFormatOptions, date: Date) => date.toLocaleDateString(language, format);
  const name = say({ month: 'long', year: 'numeric' }, shown);
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: the keys belong to the buttons inside.
    <div
      ref={panel}
      className="start-menu-place"
      style={place}
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return;
        event.stopPropagation();
        close();
        trigger.current?.focus();
      }}
      onBlur={({ currentTarget, relatedTarget }) => {
        if (relatedTarget && !currentTarget.contains(relatedTarget)) close();
      }}
    >
      <div part="popover" role="dialog" aria-label="Calendar" className="clock-calendar">
        <div part="popover.title" className="clock-calendar-title">
          <Button size="icon" aria-label="Month before" onClick={() => setShift(shift - 1)}>
            <IconChevronLeft size={16} aria-hidden="true" />
          </Button>
          <span aria-live="polite">{name}</span>
          <Button size="icon" aria-label="Next month" onClick={() => setShift(shift + 1)}>
            <IconChevronRight size={16} aria-hidden="true" />
          </Button>
        </div>
        <div part="popover.body">
          <table part="calendar" aria-label={name}>
            <thead>
              <tr>
                {weeks[0]?.map((day) => (
                  <th key={day.getDay()} part="calendar.weekday" scope="col" abbr={say({ weekday: 'long' }, day)}>
                    {say({ weekday: 'short' }, day)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {weeks.map((week) => (
                <tr key={String(week[0])}>
                  {week.map((day) => {
                    const today = day.toDateString() === now.toDateString();
                    return (
                      <td
                        key={String(day)}
                        part="calendar.day"
                        data-today={today || undefined}
                        data-outside={day.getMonth() !== shown.getMonth() || undefined}
                        aria-current={today ? 'date' : undefined}
                      >
                        {day.getDate()}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

/** The clock of a bar opens the calendar. */
export function ClockButton({ children, ...own }: { children: ReactNode; [data: `data-${string}`]: string }) {
  const button = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        {...own}
        ref={button}
        type="button"
        part="tray.clock"
        className="shell-control"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {children}
      </button>
      {open ? <Calendar trigger={button} close={() => setOpen(false)} /> : null}
    </>
  );
}
