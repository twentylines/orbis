import type { WidgetReview as Review } from '@runtipi/common/schemas/widgets';
import { useMutation, useQuery } from '@tanstack/react-query';
import { type FormEvent, useId, useMemo, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { DialogFeedback, DialogFooter, DialogSection } from '@/components/ui/Dialog/Dialog';
import { PasswordInput } from '@/components/ui/PasswordInput/PasswordInput';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/Select/Select';
import { LoadingRows } from '@/components/ui/Skeleton/loading-rows';
import { approveDraft, readReview } from './widget-files';
import { WidgetMessages, WidgetPreview } from './widget-preview';

type Source = NonNullable<Review['source']>;

const spell = (seconds: number) => {
  if (seconds % 3600 === 0) return seconds === 3600 ? 'hour' : `${seconds / 3600} hours`;
  const minutes = Math.round(seconds / 60);
  return minutes === 1 ? 'minute' : `${minutes} minutes`;
};

/** Says in one sentence what Orbis will do from now on when somebody looks at this widget. */
export function sourceSentence({ address, app, path, every, secret }: Source, appName?: string) {
  const place = address ?? `${path} of ${appName ?? app}`;
  return `While somebody looks at it, Orbis reads ${place} at most every ${spell(every)}${secret ? ` and sends your ${secret.label} there` : ''}.`;
}

export function WidgetReview({ id, onEdit, onDone }: { id: string; onEdit: () => void; onDone: () => void }) {
  const form = useId();
  const review = useQuery({
    queryKey: ['widgets', 'review', id],
    queryFn: ({ signal }) => readReview(id, signal),
    gcTime: 0,
    refetchOnWindowFocus: true,
    retry: false,
  });
  const { data } = review;
  const source = data?.source;
  const [chosen, setChosen] = useState('');
  const app = chosen || source?.apps?.[0]?.app;
  const approve = useMutation({
    meta: { invalidates: false },
    mutationFn: (secret: string) => {
      if (!data) throw new Error('Wait until the draft has loaded.');
      return approveDraft(id, { digest: data.digest, ...(app && source?.app ? { app } : {}), ...(secret ? { secret } : {}) });
    },
    onSuccess: onDone,
    // Someone changed the draft meanwhile: show what it is now.
    onError: () => void review.refetch(),
  });
  const assets = useMemo(() => (path: string) => `/api/widgets/own/${encodeURIComponent(id)}/${path}?version=draft`, [id]);
  if (!data)
    return review.isError ? (
      <DialogFeedback>{review.error.message}</DialogFeedback>
    ) : (
      <DialogSection>
        <LoadingRows label="Loading the draft" />
      </DialogSection>
    );
  const missingApp = source?.apps?.length === 0;
  const needsSecret = Boolean(source?.secret && !(source.secretKept && app === source.apps?.[0]?.app));
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    approve.mutate(String(new FormData(event.currentTarget).get('secret') ?? '').trim());
  };
  return (
    <>
      <DialogSection>
        {data.from === 'ai' ? <p>An AI app wrote this draft. Look at it before you use it.</p> : null}
        {data.content ? <WidgetPreview content={data.content} assets={assets} /> : null}
        <WidgetMessages messages={data.messages} />
        <form id={form} className="widget-review" onSubmit={submit}>
          {source ? (
            <p>{sourceSentence(source, source.apps?.find((entry) => entry.app === app)?.name)}</p>
          ) : (
            <p>It shows readings of Orbis and asks no other address.</p>
          )}
          {source?.apps && source.apps.length > 1 ? (
            <Select value={app} onValueChange={setChosen} disabled={approve.isPending}>
              <SelectTrigger id={`${form}-app`} label="App">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {source.apps.map((entry) => (
                  <SelectItem key={entry.app} value={entry.app}>
                    {`${entry.name} (${entry.app.split(':')[1]})`}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : null}
          {source?.secret && needsSecret ? (
            <PasswordInput
              name="secret"
              id={`${form}-secret`}
              label={source.secret.label}
              autoComplete="off"
              maxLength={2000}
              required
              disabled={approve.isPending}
            />
          ) : null}
        </form>
      </DialogSection>
      {missingApp ? <DialogFeedback>{`Install the app "${source?.app}" first. This widget reads from it.`}</DialogFeedback> : null}
      {approve.error ? <DialogFeedback>{approve.error.message}</DialogFeedback> : null}
      <DialogFooter>
        <Button type="button" disabled={approve.isPending} onClick={onEdit}>
          Edit
        </Button>
        <Button type="submit" form={form} intent="primary" loading={approve.isPending} disabled={!data.ok || missingApp}>
          Use this widget
        </Button>
      </DialogFooter>
    </>
  );
}
