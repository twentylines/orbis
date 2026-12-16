import { useEffect, useId, useRef, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useLocation } from 'react-router';
import { Markdown } from '@/components/markdown/markdown';
import { includedOrbisReleases, groupOrbisReleaseNotes, orbisReleaseHistoryOptions, type OrbisRelease } from '@/desktop/orbis-release';
import { useWindowVisible } from '@/desktop/window-visibility';
import type { OrbisReleaseChannel } from '@runtipi/common/schemas/orbis-release-channel';
import { formatOrbisVersion } from '@/desktop/orbis-version';
import './orbis-release-notes.css';

function ReleaseNote({ release, children, scrollable }: { release: OrbisRelease; children?: ReactNode; scrollable?: boolean }) {
  const header = useRef<HTMLElement>(null);
  const content = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const title = header.current;
    const notes = content.current;
    if (!scrollable || !title || !notes) return;
    // The fixed version strip sits outside the native scroller. Keep trackpad
    // gestures here on the same notes, even at the first or last line.
    const scrollNotes = (event: WheelEvent) => {
      if (event.ctrlKey || event.shiftKey || !event.cancelable || Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
      if (notes.scrollHeight <= notes.clientHeight) return;
      event.preventDefault();
      const unit = event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? notes.clientHeight : event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : 1;
      notes.scrollTop += event.deltaY * unit;
    };
    title.addEventListener('wheel', scrollNotes, { passive: false });
    return () => title.removeEventListener('wheel', scrollNotes);
  }, [scrollable]);
  return (
    <article className="desktop-release-note">
      <header ref={header}>
        <span>{formatOrbisVersion(release.tag)}</span>
        {release.publishedAt ? <time dateTime={release.publishedAt}>{new Date(release.publishedAt).toLocaleDateString()}</time> : null}
      </header>
      <div
        ref={content}
        className="desktop-release-note-content"
        {...(scrollable ? { role: 'region', 'aria-label': 'Release notes', tabIndex: 0 } : {})}
      >
        {release.body ? (
          <Markdown
            content={release.body.trimStart().replace(/^#\s+Orbis[^\n]*\r?\n(?:\r?\n)*/i, '')}
            className="desktop-update-markdown"
            label={`${formatOrbisVersion(release.tag)} changelog`}
          />
        ) : (
          <p>
            No changelog provided.{' '}
            <a href={release.url} target="_blank" rel="noreferrer">
              View this release on GitHub
            </a>
            .
          </p>
        )}
        {children}
      </div>
    </article>
  );
}

function IncludedNotes({ releases }: { releases: OrbisRelease[] }) {
  if (!releases.length) return null;
  return (
    <div className="desktop-release-revisions">
      <h4>Earlier included updates</h4>
      {releases.map((release) => (
        <ReleaseNote key={release.tag} release={release} />
      ))}
    </div>
  );
}

export function OrbisReleaseNotes({
  latest,
  installed,
  channel,
  compact = false,
  action,
}: {
  latest: OrbisRelease;
  installed: string | undefined;
  channel?: OrbisReleaseChannel;
  compact?: boolean;
  action?: ReactNode;
}) {
  const titleId = useId();
  const visible = useWindowVisible();
  const entry = useLocation().key;
  const lastEntry = useRef(entry);
  const options = orbisReleaseHistoryOptions(installed, latest.tag, channel);
  const history = useQuery({ ...options, enabled: visible && options.enabled, staleTime: 60_000, refetchOnMount: 'always' });
  useEffect(() => {
    if (lastEntry.current === entry) return;
    lastEntry.current = entry;
    if (visible && options.enabled) void history.refetch();
  }, [entry, visible, options.enabled, history.refetch]);
  const releases = includedOrbisReleases(latest, installed, history.data?.releases);
  const groups = groupOrbisReleaseNotes(releases.filter((release) => release.tag !== latest.tag));
  const earlierUpdates = groups.filter((group) => !group.feature).flatMap((group) => group.revisions);
  const features = groups.map((group) =>
    group.feature ? (
      <ReleaseNote key={`${latest.tag}:${group.feature.tag}`} release={group.feature}>
        <IncludedNotes releases={group.revisions} />
      </ReleaseNote>
    ) : null,
  );
  return (
    <section className="desktop-release-history" aria-labelledby={titleId}>
      <div className="desktop-release-heading">
        <h3 id={titleId}>Changelog</h3>
        {action}
      </div>
      {!compact && options.enabled ? (
        <p className="desktop-release-history-intro">
          This update includes all changes since {formatOrbisVersion(installed ?? '')}, including any updates you skipped.
        </p>
      ) : null}
      {!compact && options.enabled && history.isPending ? <output>Reading included release notes…</output> : null}
      {history.isError || (history.data && !history.data.complete) ? (
        <p className="desktop-release-history-status">
          {history.data?.truncated ? 'Showing the latest 100 included releases.' : 'Some earlier release notes are unavailable.'}{' '}
          <a href="https://github.com/twentylines/orbis/releases" target="_blank" rel="noreferrer">
            Browse all releases on GitHub
          </a>
          .
        </p>
      ) : null}
      <div className="desktop-release-history-list">
        <ReleaseNote key={latest.tag} release={latest} scrollable={compact}>
          <IncludedNotes releases={earlierUpdates} />
          {compact ? features : null}
        </ReleaseNote>
        {compact ? null : features}
      </div>
    </section>
  );
}
