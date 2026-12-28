import { IconAlertCircle } from '@tabler/icons-react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { ThemeDelivery, ThemeSubmission } from '@runtipi/common/schemas/theme/publishing';
import { type RefObject, useId, useState } from 'react';
import { InlineFeedback } from '@/components/ui/Alert/Alert';
import { Button } from '@/components/ui/Button';
import { Checkbox } from '@/components/ui/Checkbox/Checkbox';
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { PressedDialogContent } from '@/components/ui/Dialog/PressedDialogContent';
import { usePressed } from '@/components/ui/Dialog/pressed';
import { useAppContext } from '@/context/app-context';
import { formatBytes } from '@/lib/format-bytes';
import { saveFile } from '@/lib/save-file';
import { ConnectGithub } from './connect-github';
import { Pictures } from './theme-picture';
import { publishRequests, useThemeGithub, type ThemePublishing, type ThemeToPublish } from './themes-api';
import './theme-publish.css';

type Props = {
  id: string;
  name: string;
  way: 'publish' | 'withdraw';
  open: boolean;
  publishing: ThemePublishing | undefined;
  onClose: (done?: string) => void;
};
type Handover = { submission: ThemeSubmission; version?: string | undefined; next?: string | null; problem?: string | undefined };

const wordsOf = (error: unknown) => (error instanceof Error && error.message ? error.message : 'Nothing was sent. Try again.');
/** Two looks at a theme are the same when only the words about it differ. */
const goodsOf = ({ digest: _digest, notes: _notes, hints: _hints, found, by: _by, ...rest }: ThemeToPublish) =>
  JSON.stringify([rest.version, rest.previous, rest.files, rest.left, rest.problems, found.filter(({ file }) => file !== 'notes')]);

export function PublishTheme({ open, onClose, ...rest }: Props) {
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      {open ? <Steps {...rest} onClose={onClose} /> : null}
    </Dialog>
  );
}

function Steps({ id, name, way, publishing, onClose }: Omit<Props, 'open'>) {
  const opener = usePressed(true);
  const [handover, setHandover] = useState<Handover | null>(null);
  if (handover) return <Hand {...handover} opener={opener} id={id} name={name} way={way} onClose={onClose} />;
  const step: StepProps = {
    id,
    name,
    opener,
    onClose,
    onDone: ({ submission, problem }, version, next) => {
      if (problem && !submission) throw new Error(problem);
      if (submission) setHandover({ submission, version, next: next ?? null, problem });
      else onClose(`${way === 'publish' ? name : 'The withdrawal'} was sent to the theme store.${next ? ` ${next}` : ''}`);
    },
  };
  return way === 'publish' ? <Look {...step} publishing={publishing} /> : <Withdraw {...step} />;
}

type StepProps = Pick<Props, 'id' | 'name' | 'onClose'> & {
  opener: RefObject<HTMLElement | null>;
  onDone: (delivery: ThemeDelivery, version?: string, next?: string | null) => void;
};

function ConnectButton({ disabled }: { disabled: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button type="button" intent="primary" disabled={disabled} onClick={() => setOpen(true)}>
        Connect GitHub
      </Button>
      <ConnectGithub open={open} onClose={() => setOpen(false)} />
    </>
  );
}

/** Without an account the person takes the file to the store. */
function ByFile({ problem, disabled, onChoose }: { problem: string | null; disabled: boolean; onChoose: () => void }) {
  return (
    <div className="theme-publish-account">
      <p>{problem ?? 'The theme store is on GitHub. Connect your account once, and Orbis sends your themes from here.'}</p>
      <Button type="button" variant="link" disabled={disabled} onClick={onChoose}>
        Send it as a file instead
      </Button>
    </div>
  );
}

function Look({ id, name, opener, publishing, onClose, onDone }: StepProps & Pick<Props, 'publishing'>) {
  const field = useId();
  const client = useQueryClient();
  const { user } = useAppContext();
  const asks = publishing?.waiting.some((one) => one.id === id) ?? false;
  const [isAsked] = useState(asks);
  const key = ['themes', 'to-publish', id, user.id];
  const { data, error, isFetching, refetch } = useQuery({
    queryKey: key,
    queryFn: () => (isAsked ? publishRequests.asked(id) : publishRequests.prepare(id)),
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 0,
    retry: false,
  });
  const github = useThemeGithub().data;
  const isAlone = github?.available === true && !github.login;
  const [written, setWritten] = useState<string | null>(null);
  const [isFine, setFine] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const notes = written ?? data?.notes ?? '';
  const sent = publishing?.sent.find((one) => one.id === id && one.action === 'publish' && one.versions[0] === data?.version);
  const act = async (change: () => Promise<void>) => {
    setBusy(true);
    setProblem('');
    try {
      await change();
    } catch (reason) {
      setProblem(wordsOf(reason));
    } finally {
      setBusy(false);
    }
  };
  const publish = () =>
    act(async () => {
      if (!data) return;
      let look = data;
      if (notes.trim() !== data.notes) {
        look = await publishRequests.prepare(id, notes.trim());
        if (goodsOf(look) !== goodsOf(data) || (look.found.length && !isFine)) {
          client.setQueryData(key, look);
          setFine(false);
          return setProblem('Something new was found. Look at it again.');
        }
      }
      const { next, ...delivery } = await publishRequests.publish(look, look.notes, isFine);
      void client.invalidateQueries({ queryKey: ['themes', 'publishing'] });
      onDone(delivery, look.version, next);
    });
  const newKey = () =>
    act(async () => {
      await publishRequests.newKey();
      await Promise.all([client.invalidateQueries({ queryKey: ['themes', 'publishing'] }), refetch()]);
    });
  const decline = () =>
    act(async () => {
      await publishRequests.decline(id);
      void client.invalidateQueries({ queryKey: ['themes', 'publishing'] });
      onClose();
    });
  const facts = data
    ? [
        ['Version', data.version, data.previous && `now ${data.previous}`],
        ['Author', data.publisher?.name],
        ['Licence', data.licence],
        ['GitHub', data.login],
        ['Files', String(data.files.length), formatBytes(data.size)],
      ].filter(([, value]) => value)
    : [];
  const refused = Boolean(data?.problems.length);
  const same = notes.trim() === data?.notes;
  const review = same && !data?.by && (sent?.issue?.status === 'waiting' || sent?.issue?.status === 'ready') ? sent.issue.url : null;
  const saved = same && !data?.login ? sent?.submission : undefined;
  const held = busy || !data || isFetching || (data.found.length > 0 && !isFine);
  return (
    <PressedDialogContent from={opener} className="theme-publish" size={data?.pictures.length ? 'xl' : 'md'}>
      <DialogHeader>
        <DialogTitle>Publish {name}?</DialogTitle>
      </DialogHeader>
      <DialogDescription>
        {refused ? 'It cannot be published yet.' : data?.by ? `${data.by} asks. Then everybody can install it.` : 'Then everybody can install it.'}
      </DialogDescription>
      <div part="dialog.body" className="orbis-dialog-section theme-publish-body" data-pictures={data?.pictures.length ? '' : undefined}>
        {data?.pictures.length ? <Pictures name={name} urls={data.pictures} /> : null}
        <div className="theme-publish-words" aria-busy={isFetching || undefined}>
          {data ? (
            <>
              <dl>
                {facts.map(([label, value, more]) => (
                  <div key={label}>
                    <dt>{label}</dt>
                    <dd>
                      {value}
                      {more ? <small>{more}</small> : null}
                    </dd>
                  </div>
                ))}
              </dl>
              {data.problems.length ? (
                <Notes words={data.problems} />
              ) : (
                <>
                  {data.previous || data.notes ? (
                    <div className="theme-publish-notes">
                      <label part="form.label" className="form-label" htmlFor={field}>
                        What is new
                      </label>
                      <textarea
                        part="field"
                        id={field}
                        className="form-control"
                        rows={3}
                        maxLength={2000}
                        value={notes}
                        onChange={(event) => setWritten(event.target.value)}
                      />
                    </div>
                  ) : null}
                  {data.found.length ? (
                    <Notes
                      words={data.found.map(({ what, file, line, text }) =>
                        file.endsWith('.ogg') ? `${file} may hold private comments.` : `“${text}” in ${file}, line ${line}: ${what}.`,
                      )}
                    >
                      <Checkbox label="Publish it anyway" checked={isFine} onCheckedChange={setFine} />
                    </Notes>
                  ) : null}
                  {data.hints.map((hint) => (
                    <p key={hint} className="theme-publish-hint">
                      {hint}
                    </p>
                  ))}
                </>
              )}
              <details>
                <summary>All files</summary>
                <ul>
                  {data.files.map((file) => (
                    <li key={file.name}>
                      <span>{file.name}</span>
                      <small>{formatBytes(file.bytes)}</small>
                    </li>
                  ))}
                </ul>
                {data.left.length ? <p>Not used by the theme, so not published: {data.left.join(', ')}</p> : null}
                <p>{data.stays}</p>
              </details>
            </>
          ) : error ? null : (
            <p>Checking the theme…</p>
          )}
          {isAlone && data && !refused && !saved && !review ? (
            <ByFile problem={github.problem} disabled={held} onChoose={() => void publish()} />
          ) : null}
          {problem || error ? <InlineFeedback>{problem || wordsOf(error)}</InlineFeedback> : null}
        </div>
      </div>
      <DialogFooter>
        <Button
          data-cancel={!isAsked || undefined}
          type="button"
          variant="outline"
          disabled={busy}
          onClick={isAsked && data ? () => void decline() : () => onClose()}
        >
          {isAsked && data ? 'Decline' : refused || error ? 'Close' : 'Not now'}
        </Button>
        {error && publishing?.damagedKey ? (
          <Button type="button" intent="primary" loading={busy} disabled={busy} onClick={() => void newKey()}>
            Start with a new key
          </Button>
        ) : error ? (
          <Button type="button" intent="primary" disabled={isFetching} onClick={() => void refetch()}>
            Try again
          </Button>
        ) : refused ? null : review ? (
          <Button type="button" intent="primary" onClick={() => window.open(review, '_blank', 'noopener,noreferrer')}>
            View on GitHub
          </Button>
        ) : saved ? (
          <Button type="button" intent="primary" onClick={() => onDone({ submission: saved }, data?.version)}>
            Continue
          </Button>
        ) : isAlone ? (
          <ConnectButton disabled={!data || busy} />
        ) : (
          <Button type="button" intent="primary" loading={busy} disabled={held} onClick={() => void publish()}>
            Publish
          </Button>
        )}
      </DialogFooter>
    </PressedDialogContent>
  );
}

function Notes({ words, children }: { words: string[]; children?: React.ReactNode }) {
  return (
    <div className="theme-publish-warning">
      {words.map((text) => (
        <p key={text}>
          <IconAlertCircle size={20} aria-hidden="true" />
          <span>{text}</span>
        </p>
      ))}
      {children}
    </div>
  );
}

function Withdraw({ id, name, opener, onClose, onDone }: StepProps) {
  const field = useId();
  const client = useQueryClient();
  const github = useThemeGithub().data;
  const isAlone = github?.available === true && !github.login;
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const withdraw = async () => {
    setBusy(true);
    setProblem('');
    try {
      const delivery = await publishRequests.withdraw(id, reason.trim());
      void client.invalidateQueries({ queryKey: ['themes', 'publishing'] });
      onDone(delivery);
    } catch (error) {
      setProblem(wordsOf(error));
      setBusy(false);
    }
  };
  return (
    <PressedDialogContent from={opener} className="theme-publish" size="md">
      <DialogHeader>
        <DialogTitle>Withdraw {name}?</DialogTitle>
      </DialogHeader>
      <DialogDescription>Nobody can install it any more, and it is switched off on servers that have it.</DialogDescription>
      <div part="dialog.body" className="orbis-dialog-section theme-publish-body">
        <div className="theme-publish-words">
          <div className="theme-publish-notes">
            <label part="form.label" className="form-label" htmlFor={field}>
              Why? Everybody can read this.
            </label>
            <textarea
              part="field"
              id={field}
              className="form-control"
              rows={3}
              maxLength={500}
              value={reason}
              onChange={(event) => setReason(event.target.value)}
            />
          </div>
          {isAlone ? <ByFile problem={github.problem} disabled={busy || !reason.trim()} onChoose={() => void withdraw()} /> : null}
          {problem ? <InlineFeedback>{problem}</InlineFeedback> : null}
        </div>
      </div>
      <DialogFooter>
        <Button data-cancel type="button" variant="outline" disabled={busy} onClick={() => onClose()}>
          Not now
        </Button>
        {isAlone ? (
          <ConnectButton disabled={busy} />
        ) : (
          <Button type="button" intent="primary" loading={busy} disabled={busy || !reason.trim()} onClick={() => void withdraw()}>
            Withdraw
          </Button>
        )}
      </DialogFooter>
    </PressedDialogContent>
  );
}

/** GitHub has no way to receive a file from elsewhere, so the person takes it there in the browser they are signed in with. */
function Hand({
  opener,
  submission,
  version,
  next,
  problem,
  id,
  name,
  way,
  onClose,
}: Handover & Pick<Props, 'id' | 'name' | 'way' | 'onClose'> & Pick<StepProps, 'opener'>) {
  const file = useQuery({
    queryKey: ['themes', 'submission', submission.digest],
    queryFn: () => publishRequests.file(submission),
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 0,
    retry: 1,
  });
  const [isOpened, setOpened] = useState(false);
  const title = `${name}${version ? ` ${version}` : ''}`;
  return (
    <PressedDialogContent from={opener} className="theme-publish" size="md">
      <DialogHeader>
        <DialogTitle>{way === 'publish' ? 'One more step' : `Withdraw ${name}`}</DialogTitle>
      </DialogHeader>
      <DialogDescription>The theme store is on GitHub, and you need an account there.</DialogDescription>
      <div part="dialog.body" className="orbis-dialog-section theme-publish-body">
        <div className="theme-publish-words">
          {problem ? <InlineFeedback>{problem}</InlineFeedback> : null}
          <ol>
            <li>Orbis saves one file and opens the page of the store.</li>
            <li>Drop the file into the box there and send it.</li>
            <li>{way === 'publish' ? `${title} is public when the store has said yes.` : 'It is gone when the store has said yes.'}</li>
          </ol>
          {next ? <p className="theme-publish-hint">{next}</p> : null}
          {file.error ? <InlineFeedback>{wordsOf(file.error)}</InlineFeedback> : null}
        </div>
      </div>
      <DialogFooter>
        <Button data-cancel type="button" variant="outline" onClick={() => onClose()}>
          {isOpened ? 'Done' : 'Later'}
        </Button>
        {file.error ? (
          <Button type="button" intent="primary" disabled={file.isFetching} onClick={() => void file.refetch()}>
            Try again
          </Button>
        ) : (
          <Button
            type="button"
            intent="primary"
            disabled={!file.data}
            onClick={() => {
              if (!file.data) return;
              saveFile(`${id}-${version ?? 'withdraw'}.zip`, file.data);
              window.open(submission.submit, '_blank', 'noopener,noreferrer');
              setOpened(true);
            }}
          >
            Save file and open store
          </Button>
        )}
      </DialogFooter>
    </PressedDialogContent>
  );
}
