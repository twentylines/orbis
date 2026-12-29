import { Button } from '@/components/ui/Button';
import { type TailscaleStep, useTailscaleSetup } from './use-tailscale-setup';

const links = { 'enable-https': 'Turn on HTTPS in Tailscale', approve: 'Approve this server', 'sign-in': 'Sign in to Tailscale' };

export const TailscaleSetup = () => <TailscaleSetupButton step={useTailscaleSetup()} label="Set up" />;

export function TailscaleSetupButton({ step, label }: { step: TailscaleStep; label: string }) {
  if (step.kind === 'ready') return null;
  if ('url' in step)
    return (
      <Button asChild intent="primary">
        <a href={step.url} target="_blank" rel="noreferrer">
          {links[step.kind]}
        </a>
      </Button>
    );
  return (
    <Button
      type="button"
      intent="primary"
      aria-busy={step.kind === 'working'}
      disabled={step.kind === 'working'}
      onClick={'start' in step ? step.start : undefined}
    >
      {step.kind === 'working' ? step.text : step.kind === 'retry' ? 'Try again' : label}
    </Button>
  );
}
