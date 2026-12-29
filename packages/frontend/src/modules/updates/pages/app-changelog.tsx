import { useQuery } from '@tanstack/react-query';
import { IconApps, IconBrandGithub } from '@tabler/icons-react';
import { Link } from 'react-router';
import { LateMarkdown } from '@/components/markdown/late-markdown';
import { refusal, requestJson } from '@/lib/dashboard-json';

type AppReleaseNotes = { project: string; release: { tag: string; body: string; url: string; publishedAt: string | null } | null };

const notesQuery = (source: string, version: string) => ({
  queryKey: ['app-release-notes', source, version],
  queryFn: ({ signal }: { signal: AbortSignal }) =>
    requestJson(`/api/system/app-release-notes?${new URLSearchParams({ source, version })}`, {
      signal,
      timeout: 20_000,
      refused: (response) => refusal(response, 'The changelog could not be read. Try again later.'),
    }) as Promise<AppReleaseNotes>,
  staleTime: 60 * 60_000,
  refetchOnWindowFocus: false,
  retry: false,
});

/** What the makers of an app wrote about the version that is offered. */
export function AppChangelog({ name, source = '', version = '', appPath }: { name: string; source?: string; version?: string; appPath: string }) {
  const onGitHub = /^https:\/\/github\.com\//i.test(source);
  const notes = useQuery({ ...notesQuery(source, version), enabled: Boolean(onGitHub && version) });
  const release = notes.data?.release;
  const page = release?.url ?? notes.data?.project;
  return (
    <div className="app-changelog">
      {release?.body.trim() ? (
        <>
          <p className="app-changelog-version">
            <strong>{release.tag}</strong>
            {release.publishedAt ? <time dateTime={release.publishedAt}>{new Date(release.publishedAt).toLocaleDateString()}</time> : null}
          </p>
          {/* biome-ignore lint/a11y/noNoninteractiveTabindex: The keyboard has to reach a text that scrolls. */}
          <section className="app-changelog-text" aria-label={`${name} changelog`} tabIndex={0}>
            <LateMarkdown content={release.body} className="desktop-update-markdown" label={`${name} changelog`} />
          </section>
        </>
      ) : (
        <output>
          {notes.isLoading ? 'Reading the changelog…' : notes.isError ? notes.error.message : `${name} has no changelog for this version.`}
        </output>
      )}
      <div className="app-changelog-links">
        <Link part="button" className="desktop-update-action secondary" to={appPath}>
          <IconApps part="button.icon" size={17} aria-hidden="true" />
          <span part="button.label" className="orbis-control-label">
            App page
          </span>
        </Link>
        {page ? (
          <a part="button" className="desktop-update-action secondary" href={page} target="_blank" rel="noreferrer">
            <IconBrandGithub part="button.icon" size={17} aria-hidden="true" />
            <span part="button.label" className="orbis-control-label">
              GitHub
            </span>
          </a>
        ) : null}
      </div>
    </div>
  );
}
