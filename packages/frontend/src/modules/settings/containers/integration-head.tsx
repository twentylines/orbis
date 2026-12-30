import type { ReactNode } from 'react';
import { useThemed } from '@/modules/themes/theme-box';
import { SheetCard, SheetRow } from '../components/setting-rows/sheet-rows';

/** One thing Orbis works together with. Its control is a button, or a switch for all of it. */
export function Integration({
  id,
  heading,
  className = '',
  icon,
  title,
  about,
  tab,
  control,
  check = false,
  children,
}: {
  id: string;
  heading: string;
  className?: string;
  icon: ReactNode;
  title: string;
  about?: ReactNode;
  tab: string;
  control: ReactNode;
  check?: boolean;
  children: ReactNode;
}) {
  if (useThemed())
    return check ? (
      <SheetCard id={id} heading={`${heading}-title`} title={title} tab={tab}>
        <SheetRow check label={title} labelId={heading} detail={<span id={`${heading}-about`}>{about}</span>}>
          {control}
        </SheetRow>
        {children}
      </SheetCard>
    ) : (
      <SheetCard id={id} heading={heading} title={title} tab={tab} about={about} action={control}>
        {children}
      </SheetCard>
    );
  return (
    <section part="section" id={id} className={`integration ${className}`.trim()} aria-labelledby={heading}>
      <header className="integration-head">
        <span className="integration-icon">{icon}</span>
        <h2 id={heading} tabIndex={-1}>
          {title}
        </h2>
        {control}
        {about ? <p id={`${heading}-about`}>{about}</p> : null}
      </header>
      {children}
    </section>
  );
}
