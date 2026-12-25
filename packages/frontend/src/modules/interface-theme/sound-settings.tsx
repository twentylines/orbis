import { sounds, type SoundName } from '@runtipi/common/schemas/theme/registry';
import { IconPlayerPlay } from '@tabler/icons-react';
import { useRef, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/Select/Select';
import type { ThemeSounds } from './theme-sound-engine';
import { publishThemeSound } from './theme-sound-events';
import { useOwnSoundChange, useOwnSounds } from './own-sounds';
import './sound-settings.css';

export const soundLabels: Record<SoundName, string> = {
  'session.login': 'Sign in',
  'session.startup': 'Startup',
  'session.logout': 'Log out',
  'session.shutdown': 'Shutdown',
  'session.wake': 'Power button',
  'window.open': 'Open window',
  'window.close': 'Close window',
  'window.minimise': 'Minimise',
  'window.maximise': 'Maximise',
  'window.restore': 'Restore',
  'notification.info': 'Message',
  'notification.success': 'Success',
  'notification.warning': 'Warning',
  'notification.error': 'Error',
  'task.done': 'Finished',
  'task.failed': 'Failed',
  'dialog.open': 'Open form',
  'dialog.question': 'Question',
  'dialog.error': 'Problem',
  'dialog.close': 'Close question',
  navigation: 'Change page',
  control: 'Click',
};
const events = Object.keys(soundLabels) as SoundName[];

/** What plays when, for the account in every browser. */
export function SoundList({ accountId, theme }: { accountId: number; theme: { name: string; sounds: ThemeSounds } }) {
  const own = useOwnSounds(accountId, true);
  const change = useOwnSoundChange(accountId);
  const picker = useRef<HTMLInputElement>(null);
  const [asking, setAsking] = useState<SoundName>();
  const choose = (event: SoundName) => {
    setAsking(event);
    picker.current?.click();
  };
  const shown = events.filter((event) => own.data?.[event] || theme.sounds[event]);
  const rest = events.filter((event) => !shown.includes(event));
  const busy = change.isPending || own.isPending;
  const problem = change.error?.message ?? (own.error ? 'Your own sounds could not be read.' : undefined);
  return (
    <div className="sound-settings">
      <ul part="list" className="sound-settings-list">
        {shown.map((event) => {
          const mine = own.data?.[event];
          const label = soundLabels[event];
          return (
            <li key={event} part="list.item">
              <span className="sound-settings-name">
                <span part="list.item.label">{label}</span>
                <small part="list.item.detail">{mine?.name ?? theme.name}</small>
              </span>
              <span className="sound-settings-buttons">
                {mine ? (
                  <Button
                    aria-label={`Reset ${label}`}
                    disabled={busy}
                    onClick={({ currentTarget }) => {
                      if (currentTarget.nextElementSibling instanceof HTMLElement) currentTarget.nextElementSibling.focus();
                      change.mutate({ event, file: null });
                    }}
                  >
                    Reset
                  </Button>
                ) : null}
                <Button size="icon" variant="ghost" aria-label={`Play ${label}`} onClick={() => publishThemeSound(event)}>
                  <IconPlayerPlay size={18} aria-hidden="true" />
                </Button>
                <Button aria-label={`Choose a file for ${label}`} disabled={busy} onClick={() => choose(event)}>
                  Choose
                </Button>
              </span>
            </li>
          );
        })}
      </ul>
      {rest.length ? (
        <Select value="" disabled={busy} onValueChange={(event) => choose(event as SoundName)}>
          <SelectTrigger aria-label="Add a sound">
            <SelectValue placeholder="Add a sound" />
          </SelectTrigger>
          <SelectContent>
            {rest.map((event) => (
              <SelectItem key={event} value={event}>
                {soundLabels[event]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      ) : null}
      <p className="sound-settings-hint">WAV, MP3 or OGG, up to 10 seconds and 5 MB.</p>
      {problem ? <p role="alert">{problem}</p> : null}
      <input
        ref={picker}
        type="file"
        accept="audio/wav,audio/mpeg,audio/ogg,.wav,.mp3,.ogg"
        aria-label="Sound file"
        hidden
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = '';
          if (file && asking && Object.hasOwn(sounds, asking)) change.mutate({ event: asking, file });
        }}
      />
    </div>
  );
}
