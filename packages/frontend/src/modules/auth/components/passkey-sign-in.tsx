import { Button } from '@/components/ui/Button';
import { IconFingerprint } from '@tabler/icons-react';
import { useId } from 'react';
import { createPortal } from 'react-dom';
import { LateTooltip } from '@/components/ui/late-tooltip';
import './passkey-sign-in.css';

type Props = {
  available: boolean;
  loading: boolean;
  reason?: string;
  onPasskey: () => void;
  warmPasskey: () => void;
};

export function PasskeySignIn({ available, loading, reason, onPasskey, warmPasskey }: Props) {
  const id = useId();
  const explanation = available || loading ? undefined : (reason ?? 'Passkey sign-in is unavailable. You can still use your password.');

  return (
    <>
      <Button
        type="button"
        disabled={loading}
        aria-disabled={!available || loading}
        aria-describedby={explanation ? `${id}-description` : undefined}
        data-tooltip-id={explanation ? id : undefined}
        onClick={available ? onPasskey : undefined}
        onPointerEnter={warmPasskey}
        onFocus={warmPasskey}
        className="w-100 desktop-passkey-sign-in"
      >
        <IconFingerprint size={20} aria-hidden="true" />
        Sign in with a passkey
      </Button>
      {explanation ? (
        <span id={`${id}-description`} className="visually-hidden">
          {explanation}
        </span>
      ) : null}
      {explanation && typeof document !== 'undefined'
        ? createPortal(
            <LateTooltip
              id={id}
              className="desktop-passkey-tooltip"
              place="top"
              positionStrategy="fixed"
              openEvents={{ mouseenter: true, focus: true, click: true }}
              closeEvents={{ mouseleave: true, blur: true }}
              globalCloseEvents={{ escape: true, clickOutsideAnchor: true }}
              noArrow
              opacity={1}
            >
              {explanation}
            </LateTooltip>,
            document.body,
          )
        : null}
    </>
  );
}
