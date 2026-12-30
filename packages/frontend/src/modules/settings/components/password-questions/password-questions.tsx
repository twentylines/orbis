import { type AccountSecurity, accountSecuritySchema } from '@runtipi/common/schemas/account-security';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { InlineFeedback } from '@/components/ui/Alert/Alert';
import { Switch } from '@/components/ui/Switch/Switch';
import { useAppContext } from '@/context/app-context';
import { accountSecurityKey, readAccountSecurity } from '@/desktop/account-security-api';
import { useWindowVisible } from '@/desktop/window-visibility';
import { checked } from '@/lib/checked';
import { requestJson } from '@/lib/dashboard-json';
import { MEMORY_LANE } from '@/modules/memory-lane/memory-lane-name';
import { accountProblem, BackupAccountFields } from '@/modules/system-backups/backup-account-fields';
import { backupRefusal } from '@/modules/system-backups/backup-api';
import { AccountDialog } from '../account-dialog/account-dialog';
import { SettingCard, SettingRow } from '../setting-rows/setting-rows';

const questions = {
  requireRestoreAuthentication: ['Before restoring', 'Apps and the whole server'],
  requireCaptureAuthentication: ['Before downloading', `Files out of ${MEMORY_LANE}`],
} as const;
type Question = keyof typeof questions;
type Change = { question: Question; on: boolean; password?: string; totpCode?: string };

/** What needs the account password again although somebody is signed in. */
export function PasswordQuestions() {
  const { user } = useAppContext();
  const client = useQueryClient();
  const key = accountSecurityKey(user.id);
  const { data, error } = useQuery({ queryKey: key, queryFn: ({ signal }) => readAccountSecurity(signal), enabled: useWindowVisible() });
  const [asking, setAsking] = useState<{ question: Question; open: boolean } | null>(null);
  const change = useMutation({
    meta: { invalidates: false },
    mutationFn: async ({ question, on, ...account }: Change) => {
      const { revision, version: _version, ...policy } = data as AccountSecurity;
      const body = { ...policy, [question]: on, expectedRevision: revision, ...account };
      return checked(
        accountSecuritySchema,
        await requestJson('/api/account-security', { method: 'PUT', body, timeout: 20_000, refused: backupRefusal }),
        'This setting could not be saved.',
      );
    },
    onSuccess: (now) => {
      client.setQueryData(key, now);
      setAsking((current) => current && { ...current, open: false });
    },
    onError: () => client.invalidateQueries({ queryKey: key }),
  });
  const problem = accountProblem(change.error);
  return (
    <SettingCard id="setting-password-questions" title="Ask for the password" tab="Protection">
      {(Object.keys(questions) as Question[]).map((question) => {
        const [label, detail] = questions[question];
        const on = change.isPending && change.variables.question === question ? change.variables.on : data?.[question] === true;
        return (
          <SettingRow key={question} label={label} detail={detail} labelId={`setting-${question}-label`} htmlFor={`setting-${question}`} check>
            <Switch
              id={`setting-${question}`}
              aria-labelledby={`setting-${question}-label`}
              checked={on}
              disabled={!data || change.isPending}
              onCheckedChange={(next) => {
                change.reset();
                if (next) change.mutate({ question, on: true });
                else setAsking({ question, open: true });
              }}
            />
          </SettingRow>
        );
      })}
      {error || (change.error && !asking?.open) ? <InlineFeedback>{(error ?? change.error)?.message}</InlineFeedback> : null}
      <AccountDialog
        open={asking?.open === true}
        onOpenChange={(open) => {
          if (!open && !change.isPending) setAsking((current) => current && { ...current, open: false });
        }}
        title="No longer ask?"
        action="Turn off"
        pending={change.isPending}
        onSubmit={(form) => {
          const password = String(form.get('password') ?? '');
          const totpCode = String(form.get('totpCode') ?? '');
          if (asking && password) change.mutate({ question: asking.question, on: false, password, ...(totpCode && { totpCode }) });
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
