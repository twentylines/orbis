import { briefly, plainLine } from '@/components/error-details/plain-line';
import { useUnfold } from '@/components/error-details/use-unfold';

/** The plain start of why something failed. A press shows everything, because not every failure is in the list of tasks. */
export function NoticeReason({ error, recorded }: { error: string; recorded?: boolean }) {
  const { open, press } = useUnfold();
  const { line, more } = plainLine(error, briefly);
  return (
    <p part="notification.text">
      {more ? (
        <button {...press} className="orbis-notification-reason">
          {open ? error : recorded ? line : `${line.replace(/…$/, '')} …`}
        </button>
      ) : (
        line
      )}
    </p>
  );
}
