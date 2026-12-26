import type { ReactNode } from 'react';

export function IntegrationHead({
  id,
  icon,
  title,
  about,
  children,
}: {
  id: string;
  icon: ReactNode;
  title: string;
  about?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <header className="integration-head">
      <span className="integration-icon">{icon}</span>
      <h2 id={id} tabIndex={-1}>
        {title}
      </h2>
      {children}
      {about ? <p id={`${id}-about`}>{about}</p> : null}
    </header>
  );
}
