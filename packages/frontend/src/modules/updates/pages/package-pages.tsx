import { useReducedMotion } from '@/desktop/motion-preferences';
import { useUpdateExpansion } from './use-update-expansion';
import { IconChevronDown, IconPackages } from '@tabler/icons-react';
import { type ReactNode, useId, useLayoutEffect, useRef, useState } from 'react';

export function PackagePages({
  renderOverview,
  available,
  fullUpgrade,
  renderPackages,
  history,
}: {
  renderOverview: (details: ReactNode, expanded: boolean) => ReactNode;
  available: boolean;
  fullUpgrade: boolean;
  renderPackages: (lastUpdate: ReactNode, log: ReactNode) => ReactNode;
  history?: ReactNode;
}) {
  // Mount the package list and log on demand. Retain them through retraction.
  const [packagesOpen, setPackagesOpen] = useState<boolean>();
  const [historyOpen, setHistoryOpen] = useState<boolean>();
  const packagesId = useId();
  const historyId = useId();
  const title = fullUpgrade ? 'Package details' : 'Package details and exclusions';
  const showing = Boolean(packagesOpen && available);
  const reduced = useReducedMotion();
  const link = useRef<HTMLButtonElement>(null);
  const historyLink = useRef<HTMLButtonElement>(null);
  const expansion = useUpdateExpansion(showing, link, reduced);
  const historyExpansion = useUpdateExpansion(Boolean(historyOpen && history && (!available || showing)), historyLink, reduced);

  useLayoutEffect(() => {
    if (!available) setPackagesOpen(undefined);
    if (!history || (packagesOpen === undefined && available)) setHistoryOpen(undefined);
  }, [available, history, packagesOpen]);

  const historyButton = history ? (
    <button
      part="button"
      type="button"
      ref={historyLink}
      className="desktop-update-action secondary"
      aria-expanded={Boolean(historyOpen)}
      aria-controls={historyId}
      onClick={() => setHistoryOpen(!historyOpen)}
    >
      <span part="button.label" className="orbis-control-label">
        Last update
      </span>
      <IconChevronDown part="button.icon" className="update-disclosure" size={16} aria-hidden="true" />
    </button>
  ) : null;
  const historyPanel = history ? (
    <div className="host-update-expansion" ref={historyExpansion} id={historyId} data-expanded={Boolean(historyOpen)} inert={!historyOpen}>
      <div>{historyOpen !== undefined ? history : null}</div>
    </div>
  ) : null;

  return (
    <fieldset
      className="package-pages"
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.defaultPrevented || (!showing && !historyOpen)) return;
        event.stopPropagation();
        if (historyOpen) {
          setHistoryOpen(false);
          historyLink.current?.focus({ preventScroll: true });
        } else {
          setPackagesOpen(reduced ? undefined : false);
          link.current?.focus({ preventScroll: true });
        }
      }}
    >
      {renderOverview(
        available ? (
          <button
            part="button"
            type="button"
            ref={link}
            className="desktop-update-action secondary package-open"
            aria-label={showing ? 'Hide package details' : title}
            aria-expanded={showing}
            aria-controls={packagesId}
            onClick={() => setPackagesOpen(showing && reduced ? undefined : !showing)}
          >
            <span part="button.label" className="package-switch">
              <span aria-hidden={showing}>
                <IconPackages part="button.icon" size={18} aria-hidden="true" />
                Package details
              </span>
              <span aria-hidden={!showing}>
                <IconChevronDown part="button.icon" size={18} aria-hidden="true" />
                Show less
              </span>
            </span>
          </button>
        ) : (
          historyButton
        ),
        showing,
      )}
      {available ? (
        <div
          className="host-update-expansion package-expansion"
          ref={expansion}
          id={packagesId}
          data-expanded={showing}
          inert={!showing}
          onTransitionEnd={(event) => {
            if (event.target === event.currentTarget && event.propertyName === 'grid-template-rows' && !showing) setPackagesOpen(undefined);
          }}
        >
          <div>
            {showing || (!reduced && packagesOpen === false) ? (
              <div className="package-content">{renderPackages(historyButton, historyPanel)}</div>
            ) : null}
          </div>
        </div>
      ) : (
        historyPanel
      )}
    </fieldset>
  );
}
