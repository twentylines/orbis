import { useRef, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { useUserContext } from '@/context/user-context';
import { usePreferenceNameDraft } from '@/desktop/preference-name-draft';
import { useDesktopPreferences } from '@/desktop/preferences';
import { useDebouncedPreferenceSave } from '../../hooks/use-debounced-preference-save';
import { isComposingInput } from '@/lib/keyboard-input';
import { SettingRow } from '../setting-rows/setting-rows';

/** The name in the bar and on Home. */
export function ServerName() {
  const { preferences, commit, syncState } = useDesktopPreferences();
  const { sessionAbortSignal } = useUserContext();
  const { name, setName, acknowledge } = usePreferenceNameDraft(preferences.serverName);
  const [edit, setEdit] = useState<{ draft: string; signal: AbortSignal } | null>(null);
  const [invalid, setInvalid] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  const finish = () => {
    const wrong = !name.trim() || name.trim().length > 40;
    setInvalid(wrong);
    if (!wrong) setEdit({ draft: name, signal: sessionAbortSignal });
  };
  const submitted = edit?.signal === sessionAbortSignal && edit.draft === name && name !== preferences.serverName ? name : null;
  const save = useDebouncedPreferenceSave(
    submitted,
    async () => {
      const serverName = name.trim();
      if (serverName !== preferences.serverName) await commit({ serverName });
      acknowledge(name, serverName);
      setEdit((current) => (current?.draft === name && current.signal === sessionAbortSignal ? null : current));
    },
    { delay: 0, signal: sessionAbortSignal, ready: syncState !== 'loading', unsaved: name !== preferences.serverName },
  );
  return (
    <SettingRow
      label="Name"
      labelId="desktop-server-name-label"
      htmlFor="desktop-server-name"
      field
      problem={
        save.error ? (
          <p className="setting-row-problem" role="alert">
            {save.error}{' '}
            <Button type="button" variant="outline" onClick={save.retry}>
              Retry
            </Button>
          </p>
        ) : null
      }
    >
      <Input
        ref={field}
        id="desktop-server-name"
        aria-labelledby="desktop-server-name-label"
        value={name}
        maxLength={40}
        error={invalid ? 'Use a name between 1 and 40 characters.' : undefined}
        onChange={(event) => {
          setEdit(null);
          setName(event.target.value);
          setInvalid(false);
        }}
        onBlur={finish}
        onKeyDown={(event) => {
          if (event.key !== 'Enter' || isComposingInput(event.nativeEvent)) return;
          event.preventDefault();
          event.currentTarget.blur();
        }}
      />
    </SettingRow>
  );
}
