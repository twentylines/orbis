import { useEffect, useRef } from 'react';
import toast from 'react-hot-toast';
import type { CoreUpdateStatus } from '@/desktop/core-update-state';
import { useAppNames } from '@/desktop/task-centre-records';
import { dashboardFetch } from '@/lib/dashboard-session-transport';
import { nameFromUrn } from './lane-source';
import { MemoryLaneTile } from './memory-lane-icon';
import { dayLabelLower, restoreSubject, time } from './lane-words';

type Notice = NonNullable<CoreUpdateStatus['restoreNotice']>;

/** Put backs whose end somebody already saw here: in the lane's sheet, as a desktop notice, or dismissed in Settings. */
const restoresSeen = new Set<string>();
const SEEN = 'orbis.memory-lane.seen-restores.v1';
const readSeen = (): string[] => {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(SEEN) ?? '[]');
    return Array.isArray(saved) ? saved.filter((id): id is string => typeof id === 'string').slice(-20) : [];
  } catch {
    return [];
  }
};
const remember = (id: string) => {
  restoresSeen.add(id);
  try {
    localStorage.setItem(SEEN, JSON.stringify([...readSeen().filter((each) => each !== id), id].slice(-20)));
  } catch {
    /* The page still remembers it until it reloads. */
  }
};
export const restoreSeen = (id: string) => restoresSeen.has(id) || readSeen().includes(id);

const claim = async (id: string) => {
  const response = await dashboardFetch('/api/host-updates/completion-notice', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id, restore: true }),
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error();
  return (await response.json()).show === true;
};

/** Somebody saw how it ended, so neither the desktop nor Settings tell it again, also not after a reload. */
export function markRestoreSeen(id: string) {
  if (restoresSeen.has(id)) return;
  remember(id);
  void claim(id).catch(() => undefined);
}

const DAY = 24 * 60 * 60_000;
const when = (at: number) => `${dayLabelLower(at)} at ${time(at)}`;

export function restoreNoticeText(notice: Notice, appName: (urn: string) => string, momentAt: (id: string | null) => number | undefined) {
  const subject = restoreSubject(appName, notice.app, notice.path);
  if (notice.state === 'undone')
    return { title: 'Not put back', body: `${subject ?? 'The server'} was not put back. ${notice.reason ?? 'Everything stays as it was.'}`.trim() };
  const back = momentAt(notice.moment);
  const kept = momentAt(notice.safetyMoment);
  const before = notice.path ? 'The version it replaced' : `${subject} as it was before`;
  return {
    title: 'Put back',
    body: [
      `${subject ?? 'The server'} is back as it was${back ? ` ${when(back)}` : ''}.`,
      subject && kept ? `${before} is kept in the moment of ${when(kept)}.` : '',
    ]
      .filter(Boolean)
      .join(' '),
  };
}

/** Once per operator, the desktop says how the last put back ended, also after Orbis restarted for it. */
export function useRestoreNotice(notice: Notice | null | undefined, canNotify: boolean) {
  const names = useAppNames(Boolean(notice) && canNotify);
  const namesRef = useRef(names);
  namesRef.current = names;
  const claimed = useRef<string | null>(null);
  const id = notice && Date.now() - notice.at < DAY ? notice.id : null;
  const noticeRef = useRef(notice);
  noticeRef.current = notice;
  useEffect(() => {
    if (!canNotify || !id || claimed.current === id) return;
    claimed.current = id;
    void (async () => {
      try {
        if (restoreSeen(id) || !(await claim(id)) || restoreSeen(id)) return;
        remember(id);
        const shown = noticeRef.current;
        if (shown?.id !== id) return;
        // This file is part of the first load, which must not bring the schemas of the history with it.
        const history = await import('../history/history-api').then(({ readHistory }) => readHistory(AbortSignal.timeout(8000))).catch(() => null);
        const moments = history?.available ? history.moments : [];
        const { title, body } = restoreNoticeText(
          shown,
          (urn) => namesRef.current.get(urn) ?? nameFromUrn(urn),
          (moment) => moments.find((each) => each.id === moment)?.at,
        );
        const content = (
          <>
            <strong>{title}</strong>
            <span>{body}</span>
          </>
        );
        const icon = <MemoryLaneTile size={28} />;
        if (shown.state === 'undone') toast.error(content, { id: `restore-${id}`, duration: 12_000, icon });
        else toast.success(content, { id: `restore-${id}`, duration: 8000, icon });
      } catch {
        if (claimed.current === id) claimed.current = null;
      }
    })();
  }, [canNotify, id]);
}
