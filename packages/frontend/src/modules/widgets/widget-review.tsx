import type { WidgetApp, WidgetReview as Review } from '@runtipi/common/schemas/widgets';
import { useMutation, useQuery } from '@tanstack/react-query';
import { type FormEvent, useId, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { DialogFeedback, DialogFooter, DialogSection } from '@/components/ui/Dialog/Dialog';
import { PasswordInput } from '@/components/ui/PasswordInput/PasswordInput';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/Select/Select';
import { LoadingRows } from '@/components/ui/Skeleton/loading-rows';
import { approveDraft, readReview } from './widget-files';
import { WidgetInThemes, WidgetMessages } from './widget-preview';
import { useWidgetFiles } from './widget-view';

type Source = NonNullable<Review['source']>;

const spell = (seconds: number) => {
  if (seconds % 3600 === 0) return seconds === 3600 ? 'hour' : `${seconds / 3600} hours`;
  const minutes = Math.round(seconds / 60);
  return minutes === 1 ? 'minute' : `${minutes} minutes`;
};

/** Says in one sentence what Orbis will do from now on when somebody looks at this widget. */
export function sourceSentence(
  { address, app, path, every, secret }: Pick<Source, 'address' | 'app' | 'path' | 'every' | 'secret'>,
  chosen?: Pick<WidgetApp, 'name'> & { port?: number },
) {
  // Written as it is asked for, so that letters that only look like others show.
  const place = address ? (URL.parse(address)?.href ?? address) : `${path} of ${chosen?.name ?? app}${chosen?.port ? ` on port ${chosen.port}` : ''}`;
  const sentence = `While somebody looks at it, Orbis reads ${place} at most every ${spell(every)}`;
  if (!secret) return `${sentence}.`;
  const before = secret.before ? ` after "${secret.before.trim()}"` : '';
  const way = secret.header
    ? `in the header "${secret.header}"${before}.`
    : `as "${secret.query}" in the address${before}. The service can write addresses into its logs.`;
  return `${sentence} and sends your ${secret.label} there ${way}`;
}

const typeWords: Record<Source['values'][string]['type'], string> = {
  text: 'text',
  number: 'a number',
  percent: 'a percentage',
  bytes: 'a size',
  rate: 'a speed',
  duration: 'a length of time',
  temperature: 'a temperature',
  date: 'a date',
  time: 'a time',
  hour: 'a time',
  series: 'a row of numbers',
  flag: 'yes or no',
  level: 'a state',
};
/** What leaves the answer, by its place in there. The names an author gives it could say anything. */
export const sharedFields = ({ values, lists }: Pick<Source, 'values' | 'lists'>) => [
  ...Object.values(values).map(({ type, from }) => `${from} (${typeWords[type]})`),
  ...Object.values(lists).map(
    ({ from, limit, fields }) =>
      `Up to ${limit} entries of ${from || 'the answer'}, and of each ${Object.values(fields)
        .map((field) => `${field.from} (${typeWords[field.type]})`)
        .join(', ')}`,
  ),
];

type FormProps = {
  id: string;
  data: Review;
  /** Another version was saved after this one was shown. */
  changed: boolean;
  problem: Error | null;
  onEdit: () => void;
  onUse?: () => Promise<void>;
  onDone: () => void;
  onRefused: () => void;
  onShowNew: () => void;
};
function ReviewForm({ id, data, changed, problem, onEdit, onUse, onDone, onRefused, onShowNew }: FormProps) {
  const form = useId();
  const { source } = data;
  const [chosen, setChosen] = useState('');
  const app = source?.apps?.find((entry) => entry.app === chosen) ?? source?.apps?.[0];
  const approve = useMutation({
    meta: { invalidates: false },
    mutationFn: async (secret: string) => {
      await onUse?.();
      return approveDraft(id, {
        digest: data.digest,
        ...(app?.place ? { app: app.app, place: app.place } : {}),
        ...(secret ? { secret } : {}),
      });
    },
    onSuccess: onDone,
    // Someone changed the draft meanwhile: ask what it is now.
    onError: onRefused,
  });
  const assets = useWidgetFiles(id, data.digest, data.content?.assets);
  const missingApp = source?.apps?.length === 0;
  const needsSecret = Boolean(source?.secret && !(source.secretKept && app === source.apps?.[0]));
  const fields = source ? sharedFields(source) : [];
  const error = approve.error ?? problem;
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!changed) approve.mutate(String(new FormData(event.currentTarget).get('secret') ?? '').trim());
  };
  return (
    <>
      <DialogSection>
        {data.from === 'ai' ? <p>An AI app wrote this draft. Look at it before you use it.</p> : null}
        {data.content ? <WidgetInThemes content={data.content} assets={assets} /> : null}
        <WidgetMessages messages={data.messages} />
        <form id={form} className="widget-review" onSubmit={submit}>
          {source ? <p>{sourceSentence(source, app)}</p> : <p>It shows readings of Orbis and asks no other address.</p>}
          {fields.length ? (
            <div className="widget-fields">
              <p>From the answer it takes only this. Every account on this server can see it:</p>
              <ul>
                {fields.map((field) => (
                  <li key={field}>{field}</li>
                ))}
              </ul>
            </div>
          ) : null}
          {source?.apps && source.apps.length > 1 ? (
            <Select value={app?.app ?? ''} onValueChange={setChosen} disabled={approve.isPending || changed}>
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
          {source?.secret && needsSecret && !changed ? (
            <PasswordInput
              // What was typed for one app is not meant for another.
              key={app?.app}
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
      {app?.problem && !changed ? <DialogFeedback>{app.problem}</DialogFeedback> : null}
      {changed ? (
        <DialogFeedback>{`This draft or its app was changed after you opened it.${needsSecret ? ' What you entered was removed.' : ''} Look at the new version before you use it.`}</DialogFeedback>
      ) : error ? (
        <DialogFeedback>{error.message}</DialogFeedback>
      ) : null}
      <DialogFooter>
        <Button type="button" disabled={approve.isPending} onClick={onEdit}>
          Edit
        </Button>
        {changed ? (
          <Button type="button" intent="primary" onClick={onShowNew}>
            Show new version
          </Button>
        ) : (
          <Button
            type="submit"
            form={form}
            intent="primary"
            loading={approve.isPending}
            disabled={!data.ok || missingApp || app?.problem !== undefined}
          >
            Use this widget
          </Button>
        )}
      </DialogFooter>
    </>
  );
}

/** What an approval is about: these files, and the installations of the app that can be chosen. */
const targetOf = ({ digest, source }: Review) =>
  JSON.stringify([
    digest,
    ...(source?.apps ?? []).map(({ app, place }) => [app, place]).sort((left, right) => String(left[0]).localeCompare(String(right[0]))),
  ]);

/** What was shown first stays on the screen until the person asks for the newer one. Only the version they looked at can be approved. */
export function WidgetReview({
  id,
  onEdit,
  onUse,
  onDone,
  digest,
}: Pick<FormProps, 'id' | 'onEdit' | 'onUse' | 'onDone'> & { digest?: string | undefined }) {
  const review = useQuery({
    queryKey: ['widgets', 'review', id],
    queryFn: ({ signal }) => readReview(id, signal),
    gcTime: 0,
    refetchOnWindowFocus: true,
    refetchInterval: 15_000,
    retry: false,
  });
  const latest = review.data;
  const [seen, setSeen] = useState<Review>();
  if (latest && !seen) setSeen(latest);
  if (!seen)
    return review.isError ? (
      <DialogFeedback>{review.error.message}</DialogFeedback>
    ) : (
      <DialogSection>
        <LoadingRows label="Loading the draft" />
      </DialogSection>
    );
  if (digest && seen.digest !== digest) return <DialogFeedback>This draft changed. Ask to review it again.</DialogFeedback>;
  const changed = latest !== undefined && targetOf(latest) !== targetOf(seen);
  return (
    <ReviewForm
      key={targetOf(seen)}
      id={id}
      data={changed || !latest ? seen : latest}
      changed={changed}
      problem={review.error}
      onEdit={onEdit}
      onUse={onUse}
      onDone={onDone}
      onRefused={() => void review.refetch()}
      onShowNew={() => setSeen(latest)}
    />
  );
}
