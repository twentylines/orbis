import { IconChevronDown } from '@tabler/icons-react';
import { motion, useIsPresent } from 'framer-motion';
import { useId, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { AppLogo } from '@/components/app-logo/app-logo';
import { useReducedMotion } from '@/desktop/motion-preferences';
import { useThemed } from '@/modules/themes/theme-box';
import { AppChangelog } from './app-changelog';

type Props = {
  urn: string;
  name: string;
  logoUrl?: string;
  versions: string;
  status?: string;
  appPath: string;
  source?: string;
  nextVersion?: string;
  /** The button that starts the update, and its question. */
  children: (present: boolean) => ReactNode;
};

type Numbers = { app: { version: number }; info: { version?: string }; metadata: { latestVersion: number; latestDockerVersion?: string } };
export function versionsOf({ app, info, metadata }: Numbers, available: boolean) {
  const { latestDockerVersion: next } = metadata;
  if (info.version && next && info.version !== next) return `Version ${info.version}${available ? ` to ${next}` : ''}`;
  return `Version ${app.version}${available ? ` to ${metadata.latestVersion}` : ''}`;
}

/** One app with an update. It unfolds to its changelog. In a theme it opens the page of the app. */
export function AppUpdateLine({ urn, name, logoUrl, versions, status, appPath, source, nextVersion, children }: Props) {
  const reduced = useReducedMotion();
  const present = useIsPresent();
  const themed = useThemed();
  const [open, setOpen] = useState<boolean>();
  const panel = useId();
  const face = (
    <>
      <AppLogo part="list.item.icon" urn={urn} url={logoUrl} size={42} alt="" />
      <span>
        <strong part="list.item.label">{name}</strong>
        <small part="list.item.detail">{versions}</small>
        {status ? (
          <output part="status" data-status="busy" className="desktop-update-app-progress">
            {status}
          </output>
        ) : null}
      </span>
    </>
  );
  return (
    <motion.li
      part="list.item"
      {...(status ? { 'data-status': 'busy' } : undefined)}
      className="desktop-update-app"
      inert={!present}
      exit={{ opacity: 0, height: 0, paddingBlock: 0, minHeight: 0 }}
      transition={{ duration: reduced ? 0 : 0.25 }}
    >
      {themed ? (
        <Link className="desktop-update-app-info" to={appPath}>
          {face}
        </Link>
      ) : (
        <button type="button" className="desktop-update-app-info" aria-expanded={Boolean(open)} aria-controls={panel} onClick={() => setOpen(!open)}>
          {face}
          <IconChevronDown className="update-disclosure" size={18} aria-hidden="true" />
        </button>
      )}
      {children(present)}
      {themed ? null : (
        <div className="host-update-expansion" id={panel} data-expanded={Boolean(open)} inert={!open}>
          <div>{open === undefined ? null : <AppChangelog name={name} source={source} version={nextVersion} appPath={appPath} />}</div>
        </div>
      )}
    </motion.li>
  );
}
