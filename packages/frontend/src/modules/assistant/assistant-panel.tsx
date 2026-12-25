import type { AssistantAction, AssistantConversation, AssistantConversationSummary } from '@runtipi/common/schemas/assistant';
import { IconArrowUp, IconHistory, IconMessagePlus, IconPlayerStopFilled, IconTrash } from '@tabler/icons-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { type FormEvent, type KeyboardEvent, useEffect, useId, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { Button } from '@/components/ui/Button';
import { InlineFeedback } from '@/components/ui/Alert/Alert';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/Select/Select';
import { readJson, requestJson } from '@/lib/dashboard-json';
import { isComposingInput } from '@/lib/keyboard-input';
import { useRefusal } from '@/lib/use-refusal';
import { ConfirmDialog } from '@/modules/app/components/dialogs/confirm-dialog';
import { assistantKey, assistantStatus } from './assistant-access';
import { AssistantMessage } from './assistant-message';
import { useConversation } from './use-conversation';
import './assistant-panel.css';

const listKey = [...assistantKey, 'conversations'];
/** Keeps the end in view while the content grows, unless the person scrolled away from it. */
const keepEnd = (follow: { current: boolean }) => (content: HTMLDivElement | null) => {
  const scroller = content?.parentElement;
  if (!content || !scroller || typeof ResizeObserver === 'undefined') return;
  const observer = new ResizeObserver(() => {
    if (follow.current) scroller.scrollTop = scroller.scrollHeight;
  });
  observer.observe(content);
  return () => observer.disconnect();
};
const moment = (at: number) => new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

function Conversations({ onOpen, onRemoved }: { onOpen: (id: string) => void; onRemoved: (id: string) => void }) {
  const client = useQueryClient();
  const refused = useRefusal();
  const [removing, setRemoving] = useState<AssistantConversationSummary>();
  const list = useQuery({
    queryKey: listKey,
    queryFn: async ({ signal }) =>
      (
        await readJson<{ conversations: AssistantConversationSummary[] }>(
          '/api/assistant/conversations',
          AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
          'Your conversations could not be read. Try again.',
        )
      ).conversations,
    retry: false,
  });
  const remove = useMutation({
    meta: { invalidates: false },
    mutationFn: ({ id }: AssistantConversationSummary) =>
      requestJson(`/api/assistant/conversations/${id}`, { method: 'DELETE', timeout: 20_000, refused }),
    onSuccess: (_, { id }) => {
      setRemoving(undefined);
      onRemoved(id);
      return client.invalidateQueries({ queryKey: listKey });
    },
  });
  return (
    <div className="assistant-scroll">
      <div>
        {list.data?.length ? (
          <ul className="assistant-conversations">
            {list.data.map((conversation) => (
              <li key={conversation.id}>
                <button type="button" onClick={() => onOpen(conversation.id)}>
                  <strong>{conversation.title}</strong>
                  <small>{moment(conversation.updatedAt)}</small>
                </button>
                <Button type="button" size="icon" aria-label={`Delete ${conversation.title}`} onClick={() => setRemoving(conversation)}>
                  <IconTrash size={20} aria-hidden="true" />
                </Button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="assistant-hint">{list.isPending ? 'Loading…' : list.isError ? list.error.message : 'No conversations yet.'}</p>
        )}
        <ConfirmDialog
          title="Delete this conversation?"
          submitLabel="Delete"
          intent="danger"
          size="sm"
          isOpen={removing !== undefined}
          onClose={() => {
            setRemoving(undefined);
            remove.reset();
          }}
          onConfirm={() => removing && remove.mutate(removing)}
        >
          {remove.error ? remove.error.message : 'It is deleted from this server. The AI company may keep what was sent to it.'}
        </ConfirmDialog>
      </div>
    </div>
  );
}

export function AssistantPanel({ open, request, onClose }: { open: boolean; request: { question: string }; onClose: () => void }) {
  const field = useId();
  const client = useQueryClient();
  const navigate = useNavigate();
  const refused = useRefusal();
  const [id, setId] = useState<string | null>(null);
  const [listed, setListed] = useState(false);
  const [draft, setDraft] = useState('');
  const [chosen, setChosen] = useState<string>();
  const [deciding, setDeciding] = useState<ReadonlySet<string>>(new Set());
  const input = useRef<HTMLTextAreaElement>(null);
  const follow = useRef(true);
  const [end] = useState(() => keepEnd(follow));
  const status = useQuery({ ...assistantStatus, enabled: open, staleTime: 30_000 });
  const conversation = useConversation(id, open);
  const { data, running, show } = conversation;

  const start = (question = '') => {
    setId(null);
    setListed(false);
    setDraft(question);
    follow.current = true;
    ask.reset();
    decide.reset();
    stop.reset();
    input.current?.focus({ preventScroll: true });
  };
  const seen = useRef<typeof request>(undefined);
  useEffect(() => {
    if (seen.current === request) return;
    seen.current = request;
    if (request.question) start(request.question);
  });

  const ready = status.data?.programs.filter(({ state }) => state === 'ready') ?? [];
  const choice = data?.choice ?? status.data?.choice;
  const program = ready.find((one) => one.id === (chosen ?? choice?.program ?? status.data?.program)) ?? ready[0];
  const options = choice && choice.program === program?.id ? choice : { model: 'default', effort: 'default' };

  const ask = useMutation({
    meta: { invalidates: false },
    mutationFn: (text: string) =>
      requestJson('/api/assistant/messages', {
        body: { ...(id ? { conversation: id } : {}), program: program?.id, model: options.model, effort: options.effort, text },
        timeout: 30_000,
        refused,
      }) as Promise<AssistantConversation>,
    onSuccess: (next) => {
      show(next);
      setId(next.id);
      setDraft('');
      follow.current = true;
      void client.invalidateQueries({ queryKey: listKey });
    },
    onError: () => void client.invalidateQueries({ queryKey: assistantKey }),
  });
  const stop = useMutation({
    onSuccess: () => void conversation.refetch(),
    meta: { invalidates: false },
    mutationFn: () => requestJson(`/api/assistant/conversations/${id}/stop`, { method: 'POST', timeout: 20_000, refused }),
  });
  const decide = useMutation({
    meta: { invalidates: false },
    mutationFn: ({ action, confirm }: { action: AssistantAction; confirm: boolean }) =>
      requestJson(`/api/assistant/conversations/${id}/actions/${action.id}${action.reviewing ? '/reviewed' : ''}`, {
        body: { confirm },
        timeout: 150_000,
        refused,
      }) as Promise<AssistantConversation>,
    onMutate: ({ action }) => setDeciding((current) => new Set(current).add(action.id)),
    onSuccess: (next, { confirm }) => {
      show(next);
      if (confirm) void client.invalidateQueries({ predicate: ({ queryKey }) => queryKey[0] !== assistantKey[0] });
    },
    onError: () => void conversation.refetch(),
    onSettled: (_data, _error, { action }) =>
      setDeciding((current) => {
        const next = new Set(current);
        next.delete(action.id);
        return next;
      }),
  });

  const text = draft.trim();
  const canSend = Boolean(text && program && !ask.isPending && !running && !(id && !data));
  const send = () => canSend && ask.mutate(text);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    send();
  };
  const submitByKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Enter' || event.shiftKey || isComposingInput(event.nativeEvent)) return;
    if (window.matchMedia('(pointer: coarse)').matches) return;
    event.preventDefault();
    send();
  };
  const settings = () => {
    onClose();
    void navigate('/settings?tab=integrations&setting=assistant');
  };
  const missing = status.isError
    ? status.error.message
    : status.data && !status.data.enabled
      ? 'Ask Orbis is off. Switch it on in the settings.'
      : (status.data?.unavailable ??
        (status.data && !program
          ? (status.data.programs.find(({ chosen: allowed }) => allowed)?.hint ?? 'Choose in the settings which AI tool of this server answers.')
          : undefined));
  const failure = ask.error ?? decide.error ?? stop.error ?? conversation.error;

  return (
    <Dialog open={open} onOpenChange={(next) => next || onClose()}>
      <DialogContent
        className="assistant-panel"
        aria-describedby={undefined}
        onOpenAutoFocus={(event) => {
          if (!input.current) return;
          event.preventDefault();
          input.current.focus({ preventScroll: true });
        }}
      >
        <DialogHeader
          actions={
            <>
              <Button
                type="button"
                size="icon"
                className="orbis-dialog-close"
                aria-label="Conversations"
                aria-pressed={listed}
                onClick={() => setListed(!listed)}
              >
                <IconHistory size={20} aria-hidden="true" />
              </Button>
              <Button type="button" size="icon" className="orbis-dialog-close" aria-label="New conversation" onClick={() => start()}>
                <IconMessagePlus size={20} aria-hidden="true" />
              </Button>
            </>
          }
        >
          <DialogTitle>{listed ? 'Conversations' : 'Ask Orbis'}</DialogTitle>
        </DialogHeader>
        {listed ? (
          <Conversations
            onOpen={(next) => {
              start();
              setId(next);
            }}
            onRemoved={(removed) => {
              client.removeQueries({ queryKey: [...assistantKey, 'conversation', removed] });
              if (removed === id) setId(null);
            }}
          />
        ) : (
          <>
            <div
              className="assistant-scroll"
              role="log"
              aria-label="Conversation"
              aria-busy={running}
              onScroll={({ currentTarget }) => {
                follow.current = currentTarget.scrollHeight - currentTarget.scrollTop - currentTarget.clientHeight < 48;
              }}
            >
              <div ref={end}>
                {data ? (
                  data.messages.map((message) => (
                    <AssistantMessage
                      key={message.id}
                      message={message}
                      deciding={deciding}
                      onDecide={(action, confirm) => decide.mutate({ action, confirm })}
                      onLeave={onClose}
                    />
                  ))
                ) : (
                  <p className="assistant-hint">
                    {id
                      ? conversation.isError
                        ? null
                        : 'Loading…'
                      : 'Ask about your apps, storage, updates or logs. Nothing on this server changes until you confirm it here.'}
                  </p>
                )}
                {failure ? <InlineFeedback>{failure.message}</InlineFeedback> : null}
              </div>
            </div>
            {missing ? (
              <div className="assistant-compose assistant-missing">
                <p>{missing}</p>
                <Button type="button" intent="primary" onClick={settings}>
                  Open settings
                </Button>
              </div>
            ) : (
              <form className="assistant-compose" onSubmit={submit}>
                <textarea
                  ref={input}
                  id={`${field}-text`}
                  className="form-control"
                  aria-label="Your question"
                  placeholder="Ask a question"
                  rows={1}
                  maxLength={8000}
                  value={draft}
                  onChange={(event) => setDraft(event.target.value)}
                  onKeyDown={submitByKey}
                />
                {running ? (
                  <Button type="button" size="icon" aria-label="Stop" disabled={stop.isPending} onClick={() => stop.mutate()}>
                    <IconPlayerStopFilled size={20} aria-hidden="true" />
                  </Button>
                ) : (
                  <Button type="submit" size="icon" intent="primary" aria-label="Send" disabled={!canSend}>
                    <IconArrowUp size={20} aria-hidden="true" />
                  </Button>
                )}
                {program ? (
                  <div className="assistant-program">
                    {ready.length > 1 ? (
                      <Select value={program.id} onValueChange={setChosen} disabled={running}>
                        <SelectTrigger fitContent id={`${field}-program`} aria-label="AI tool">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {ready.map((one) => (
                            <SelectItem key={one.id} value={one.id}>
                              {one.name}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    ) : null}
                    <p>{`${program.name} of ${program.account} answers. This conversation and what it looks up here go to ${program.company}.`}</p>
                  </div>
                ) : null}
              </form>
            )}
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
