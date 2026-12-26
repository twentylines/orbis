import { type VariantProps, cva } from 'class-variance-authority';
import clsx from 'clsx';
import { IconAlertCircle } from '@tabler/icons-react';
import { ErrorDetails } from '@/components/error-details/error-details';
import { plainLine } from '@/components/error-details/plain-line';

const alertVariants = cva('alert', {
  variants: {
    variant: {
      default: '',
      success: 'alert-success',
      info: 'alert-info',
      warning: 'alert-warning',
      danger: 'alert-danger',
    },
  },
});

const levels = { success: 'success', warning: 'warning', danger: 'error', info: undefined, default: undefined } as const;

export interface AlertProps extends React.HTMLAttributes<HTMLDivElement>, VariantProps<typeof alertVariants> {
  dismissible?: boolean;
}

const Alert = ({ className, dismissible, variant, ...props }: AlertProps) => (
  <div
    part="notice"
    data-level={levels[variant ?? 'default']}
    className={clsx('alert', className, dismissible && 'alert-dismissible', alertVariants({ variant }))}
    role="alert"
    {...props}
  >
    {props.children}
  </div>
);
Alert.displayName = 'Alert';

const AlertHeading = ({ className, ...props }: React.HTMLAttributes<HTMLHeadingElement>) => (
  <h4 part="notice.title" className={clsx('alert-heading', className)} {...props} />
);
AlertHeading.displayName = 'AlertHeading';

const AlertDescription = ({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) => (
  <div part="notice.text" className={clsx('alert-description', className)} {...props} />
);
AlertDescription.displayName = 'AlertDescription';

const AlertIcon = ({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) => (
  <div part="notice.icon" className={clsx('alert-icon', className)} {...props}>
    {props.children}
  </div>
);
AlertIcon.displayName = 'AlertIcon';

const InlineFeedback = ({ children, variant = 'danger', ...props }: AlertProps) => (
  <Alert variant={variant} {...props}>
    <AlertIcon>
      <IconAlertCircle size={20} aria-hidden="true" />
    </AlertIcon>
    <AlertDescription>{typeof children === 'string' && plainLine(children).more ? <ErrorDetails error={children} /> : children}</AlertDescription>
  </Alert>
);

export { Alert, AlertHeading, AlertDescription, AlertIcon, InlineFeedback };
