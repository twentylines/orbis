import { useState } from 'react';
import { InlineFeedback } from '@/components/ui/Alert/Alert';
import { Switch } from '@/components/ui/Switch/Switch';
import { accountProblem, BackupAccountFields } from '@/modules/system-backups/backup-account-fields';
import { useSsh, useSshChange } from '../../hooks/use-ssh';
import { AccountDialog } from '../account-dialog/account-dialog';
import { SettingCard, SettingRow } from '../setting-rows/setting-rows';

export function RemoteAccess() {
  const { data: ssh } = useSsh();
  const [asking, setAsking] = useState(false);
  const change = useSshChange(() => setAsking(false));
  if (!ssh?.available) return null;
  const { user, address } = ssh;
  const on = change.isPending ? change.variables.enabled : ssh.enabled;
  const problem = accountProblem(change.error);
  return (
    <SettingCard id="setting-remote-access" title="Remote access" tab="Advanced">
      <SettingRow
        label="SSH"
        labelId="setting-ssh-label"
        htmlFor="setting-ssh"
        check
        detail={on && user && address ? `ssh ${user}@${address}` : 'Linux terminal from another computer'}
      >
        <Switch
          id="setting-ssh"
          aria-labelledby="setting-ssh-label"
          checked={on}
          disabled={change.isPending}
          onCheckedChange={(enabled) => {
            change.reset();
            if (enabled) setAsking(true);
            else change.mutate({ enabled });
          }}
        />
      </SettingRow>
      {change.error && !asking ? <InlineFeedback>{change.error.message}</InlineFeedback> : null}
      <AccountDialog
        open={asking}
        onOpenChange={(open) => {
          if (!open && !change.isPending) setAsking(false);
        }}
        title="Turn on SSH?"
        action="Turn on"
        pending={change.isPending}
        onSubmit={(form) => {
          const password = String(form.get('password') ?? '');
          const totpCode = String(form.get('totpCode') ?? '');
          if (password) change.mutate({ enabled: true, password, ...(totpCode && { totpCode }) });
        }}
      >
        <BackupAccountFields label="Current password" disabled={change.isPending} problem={problem} />
        {change.error && !problem ? (
          <p className="setting-row-problem" role="alert">
            {change.error.message}
          </p>
        ) : null}
      </AccountDialog>
    </SettingCard>
  );
}
