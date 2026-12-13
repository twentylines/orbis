import { Button } from '@/components/ui/Button';

export function AppSettingsSaveButton({
  formId,
  pending,
  disabled,
  header = false,
}: {
  formId: string;
  pending: boolean;
  disabled?: boolean;
  header?: boolean;
}) {
  return (
    <Button
      className={header ? 'app-window-header-save' : undefined}
      type="submit"
      intent="primary"
      form={formId}
      disabled={pending || disabled}
      aria-busy={pending}
    >
      Save
    </Button>
  );
}
