import { SheetRow } from '@/modules/settings/components/setting-rows/sheet-rows';
import { useThemed } from '@/modules/themes/theme-box';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useState, type ReactNode } from 'react';
import { Button } from '@/components/ui/Button';
import { Switch } from '@/components/ui/Switch/Switch';
import { InlineFeedback } from '@/components/ui/Alert/Alert';
import { requestJson } from '@/lib/dashboard-json';
import { useRefusal } from '@/lib/use-refusal';
import { BackupAccountFields } from '@/modules/system-backups/backup-account-fields';
import { assistantStatus } from './assistant-access';

export function RootCommands({ children }: { children?: ReactNode }) {
  const id = useId();
  const client = useQueryClient();
  const refused = useRefusal();
  const { data } = useQuery({ ...assistantStatus, enabled: !!children });
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const change = async (values?: FormData) => {
    const totpCode = values?.get('totpCode');
    setBusy(true);
    setProblem('');
    try {
      await requestJson('/api/assistant/root', {
        body: values ? { allow: true, password: values.get('password'), ...(totpCode && { totpCode }) } : { allow: false },
        timeout: 20000,
        refused,
      });
      await client.cancelQueries({ queryKey: assistantStatus.queryKey });
      client.setQueryData(assistantStatus.queryKey, (status) => status && { ...status, allowsRoot: !!values });
      setEditing(false);
    } catch (error) {
      setProblem(error instanceof Error ? error.message : 'The permission could not be changed.');
    } finally {
      setBusy(false);
    }
  };
  if (children && data?.allowsRoot) return children;
  if (data?.allowsRoot === undefined) return children ? <span>Checking root permission…</span> : null;
  return (
    <>
      {children ? null : (
        <AssistantPermission
          id={id}
          name="Commands as root"
          about="In Full access, you approve each command. It can break the server."
          checked={data.allowsRoot}
          disabled={busy}
          onChange={(on) => (on ? setEditing(true) : void change())}
        />
      )}
      {children || editing ? (
        <form
          className="assistant-root-form"
          onSubmit={(event) => {
            event.preventDefault();
            event.stopPropagation();
            if (!busy) void change(new FormData(event.currentTarget));
          }}
        >
          <BackupAccountFields id={id} label="Your password" disabled={busy} />
          <div className="ask-answers">
            <Button type="submit" disabled={busy}>
              Allow commands as root
            </Button>
            {children ? null : (
              <Button
                type="button"
                disabled={busy}
                onClick={() => {
                  setEditing(false);
                  setProblem('');
                }}
              >
                Cancel
              </Button>
            )}
          </div>
        </form>
      ) : null}
      {problem ? <InlineFeedback>{problem}</InlineFeedback> : null}
    </>
  );
}

export function AssistantPermission({
  id,
  name,
  about,
  checked,
  disabled,
  onChange,
}: {
  id: string;
  name: string;
  about: string;
  checked: boolean;
  disabled: boolean;
  onChange: (on: boolean) => void;
}) {
  const themed = useThemed();
  const control = (
    <Switch
      id={`${id}-switch`}
      aria-labelledby={id}
      aria-describedby={themed ? `${id}-detail` : `${id}-about`}
      checked={checked}
      disabled={disabled}
      onCheckedChange={onChange}
    />
  );
  if (themed)
    return (
      <SheetRow check label={name} labelId={id} htmlFor={`${id}-switch`} detail={about}>
        {control}
      </SheetRow>
    );
  return (
    <div className="assistant-permission">
      <div>
        <strong id={id}>{name}</strong>
        <small id={`${id}-about`}>{about}</small>
      </div>
      {control}
    </div>
  );
}
