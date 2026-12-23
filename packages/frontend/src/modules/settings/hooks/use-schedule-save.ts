import { useRef, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { useTimeField } from '@/components/ui/TimeField/TimeField';
import { useUserContext } from '@/context/user-context';
import { useDesktopPreferences } from '@/desktop/preferences';
import type { AutomaticScheduleEdit } from '../helpers/update-schedule-draft';
import { useDebouncedPreferenceSave } from './use-debounced-preference-save';

type Lifetime = Readonly<{ epoch: object; signal: AbortSignal; version: number }>;
type Write = Lifetime & AutomaticScheduleEdit;
type Draft = { time: string | null; epoch: object; version: number };

type Options<Schedule> = {
  scope: string;
  savedTime: string | null;
  ready: boolean;
  read: (signal: AbortSignal) => Promise<Schedule>;
  submit: (latest: Schedule, edit: AutomaticScheduleEdit, signal: AbortSignal) => Promise<Schedule>;
  onSaved: (schedule: Schedule, edit: AutomaticScheduleEdit) => void;
};

/** Saves schedule edits against the latest revision, and only within the session that made them. */
export function useScheduleSave<Schedule>({ scope, savedTime, ready, read, submit, onSaved }: Options<Schedule>) {
  const { preferences, updateAppearance } = useDesktopPreferences();
  const { sessionEpoch, sessionAbortSignal } = useUserContext();
  const currentEpoch = useRef(sessionEpoch);
  currentEpoch.current = sessionEpoch;
  const editVersion = useRef(0);
  const assertCurrent = (write: Lifetime) => {
    write.signal.throwIfAborted();
    if (write.epoch !== currentEpoch.current) throw new DOMException('The settings session changed.', 'AbortError');
  };
  const [draft, setDraft] = useState<Draft | null>(null);
  const [requestedTime, setRequestedTime] = useState<Write | null>(null);
  const [requestedMode, setRequestedMode] = useState<Write | null>(null);
  const activeDraft = draft?.epoch === sessionEpoch ? draft : null;
  const save = useMutation({
    meta: { invalidates: false },
    scope: { id: scope },
    networkMode: 'always',
    retry: false,
    mutationFn: async (write: Write) => {
      assertCurrent(write);
      const latest = await read(write.signal);
      assertCurrent(write);
      const result = await submit(latest, write, write.signal);
      assertCurrent(write);
      return result;
    },
    onSuccess: (result, write) => {
      if (write.signal.aborted || write.epoch !== currentEpoch.current) return;
      onSaved(result, write);
      if (write.time !== undefined) {
        setDraft((current) => (current?.epoch === write.epoch && current.version === write.version ? null : current));
        setRequestedTime((current) => (current === write ? null : current));
      }
      if (write.mode !== undefined) setRequestedMode((current) => (current === write ? null : current));
    },
  });
  const time = useTimeField({
    value: activeDraft ? activeDraft.time : savedTime,
    format: preferences.appearance.timeFormat,
    onFormatChange: (timeFormat) => updateAppearance({ timeFormat }),
    onChange: (next) => setDraft({ time: next, epoch: sessionEpoch, version: ++editVersion.current }),
  });
  const writeTime = requestedTime?.epoch === sessionEpoch && requestedTime.time === time.value ? requestedTime : null;
  const writeMode = requestedMode?.epoch === sessionEpoch ? requestedMode : null;
  const timeSave = useDebouncedPreferenceSave(
    writeTime ? String(writeTime.version) : null,
    async () => {
      if (writeTime) await save.mutateAsync(writeTime);
    },
    { delay: 0, ready, signal: sessionAbortSignal, unsaved: activeDraft !== null && time.value !== savedTime },
  );
  const modeSave = useDebouncedPreferenceSave(
    writeMode ? String(writeMode.version) : null,
    async () => {
      if (writeMode) await save.mutateAsync(writeMode);
    },
    { delay: 0, ready, signal: sessionAbortSignal },
  );
  return {
    time,
    timeSave,
    modeSave,
    requestedMode: writeMode?.mode,
    changeMode: (mode: Write['mode']) => setRequestedMode({ mode, epoch: sessionEpoch, signal: sessionAbortSignal, version: ++editVersion.current }),
    commitTime: (next: string) => {
      if (next === savedTime) {
        setDraft(null);
        setRequestedTime(null);
        return;
      }
      if (requestedTime?.time === next && requestedTime.epoch === sessionEpoch) return;
      setRequestedTime({ time: next, epoch: sessionEpoch, signal: sessionAbortSignal, version: editVersion.current });
    },
  };
}
