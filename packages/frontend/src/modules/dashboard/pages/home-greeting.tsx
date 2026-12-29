import { greetingForHour, homeDate } from './home-greeting-time';
import { useContext, useEffect, useState, type Ref } from 'react';
import { PastTime } from '@/desktop/past-time';

const minute = 60_000;

export function HomeGreeting({
  headingRef,
  focusable,
  hint,
}: {
  headingRef: Ref<HTMLHeadingElement>;
  focusable: boolean;
  hint?: string | undefined;
}) {
  const [now, setDate] = useState(() => new Date());
  const past = useContext(PastTime);
  const date = past === null ? now : new Date(past);

  useEffect(() => {
    let timer: number;
    const refresh = () => {
      window.clearTimeout(timer);
      setDate(new Date());
      schedule();
    };
    const schedule = () => {
      timer = window.setTimeout(refresh, minute - (Date.now() % minute));
    };
    schedule();
    document.addEventListener('visibilitychange', refresh);
    return () => {
      document.removeEventListener('visibilitychange', refresh);
      window.clearTimeout(timer);
    };
  }, []);

  const hour = date.getHours();
  const greeting = greetingForHour(hour);
  const machineDate = [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((value) => String(value).padStart(2, '0')).join('-');

  return (
    <div className="workspace-heading-copy workspace-greeting">
      <h1 ref={headingRef} tabIndex={focusable ? -1 : undefined}>
        {greeting}
      </h1>
      <p className="workspace-subline" data-hint={hint}>
        <time dateTime={machineDate}>{homeDate(date)}</time>
      </p>
    </div>
  );
}
