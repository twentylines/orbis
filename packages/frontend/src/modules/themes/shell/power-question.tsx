import { IconLogout, IconPower } from '@tabler/icons-react';
import type { ComponentType } from 'react';
import { ErrorBoundary } from 'react-error-boundary';
import { Button } from '@/components/ui/Button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { useAppContext } from '@/context/app-context';
import './shell.css';

export type PowerBoxProps = { close: () => void; logOut: () => void };
/** Turning the server off or restarting it belongs to Sentinel, which still answers while Orbis is away. */
export function PowerQuestion({ close, logOut }: PowerBoxProps) {
  const { operator } = useAppContext().user;
  return (
    <Dialog open onOpenChange={(open) => open || close()}>
      <DialogContent size="sm">
        <DialogHeader>
          <DialogTitle>End your session</DialogTitle>
          <DialogDescription>Your apps keep running when you log out.</DialogDescription>
        </DialogHeader>
        <div part="power" className="power-choices">
          <button
            type="button"
            part="power.choice"
            className="shell-control"
            onClick={() => {
              close();
              logOut();
            }}
          >
            <IconLogout part="power.choice.icon" size={24} aria-hidden="true" />
            <span part="power.choice.label">Log out</span>
          </button>
          {operator ? (
            <button type="button" part="power.choice" className="shell-control" onClick={() => window.location.assign('/recovery/')}>
              <IconPower part="power.choice.icon" size={24} aria-hidden="true" />
              <span part="power.choice.label">Restart or turn off</span>
              <small part="power.choice.detail">Opens Sentinel</small>
            </button>
          ) : null}
        </div>
        <DialogFooter>
          <Button onClick={close}>Cancel</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** The same in the box of a theme. */
export function EndSession({ Box, ...props }: { Box: ComponentType<PowerBoxProps> | undefined } & PowerBoxProps) {
  const plain = <PowerQuestion {...props} />;
  if (!Box) return plain;
  return (
    <ErrorBoundary fallback={plain} onError={(error) => console.error('The box of this theme broke, so Orbis draws its own.', error)}>
      <Box {...props} />
    </ErrorBoundary>
  );
}
