import { IconHistory, IconMessageCircle, IconTrash } from '@tabler/icons-react';
import type {
  AssistantAction,
  AssistantChoice,
  AssistantConversation,
  AssistantConversationSummary,
  AssistantFavourite,
  AssistantMode,
  AssistantPage,
  AssistantQueued,
  AssistantReport,
  AssistantStatus,
} from '@runtipi/common/schemas/assistant';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { OrbisLogo } from '@/components/orbis-logo/orbis-logo';
import { useAppContext } from '@/context/app-context';
import { useAppLauncher } from '@/desktop/app-launcher';
import { serverParam } from '@/desktop/cluster';
import { ClusterContext } from '@/desktop/cluster-context';
import { revealDockerCard } from '@/desktop/docker-inventory';
import { copyText } from '@/lib/clipboard';
import { readJson, requestJson } from '@/lib/dashboard-json';
import { useRefusal } from '@/lib/use-refusal';
import { useAppStoreState } from '@/stores/app-store';
import { assistantKey, assistantStatus } from '../assistant/assistant-access';
import { useConversation } from '../assistant/use-conversation';
import { dropConversation, keepConversation } from './ask-kept';
import { choiceOf, modeWarnings, readyPrograms, saveChoice, savedChoice, savedOffer, saveOffer, usableChoice } from './ask-models';
import { currentStep } from './ask-activity';
import { stepOf, type SentQuestion } from './ask-chat';
import { waitingIn } from './ask-waiting';
import type { AskAct, AskRow, KnownApp } from './ask-row';
import type { Doable } from './use-ask-doing';
import { useAskDoing } from './use-ask-doing';
import { useAskRows, type AskScope } from './use-ask-rows';
import { type TakenFiles, useAskFiles } from './use-ask-files';
import { useDecisions } from './use-decisions';
import { prepareAssistant } from './prepare';
import { useRingPulse } from './use-ring';
import { sureInAnyTheme } from '../themes/loader/plain-question';

const listKey = [...assistantKey, 'conversations'];
const suggestion = 'What is using my disk?';
const earlierWords = /^(?:(?:my )?(?:earlier|previous|past|old|last) (?:questions?|chats?|conversations?|answers?)|conversations?|chats?)$/i;
const pages: Record<Extract<AssistantPage, string>, string> = {
  passkeys: 'security&setting=passkeys',
  'two-factor': 'security&setting=two-factor',
  account: 'security&setting=username',
  integrations: 'integrations&setting=assistant',
  backups: 'backups&setting=server-backups',
  'memory-lane': 'backups&setting=memory-lane',
  pairing: 'cluster&setting=cluster-pairing',
  network: 'general',
  themes: 'customise&setting=theme-packs',
};
const moment = (at: number) => new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

export type AskView = 'search' | 'chat' | 'earlier';
type Question = { question: string; conversation?: string; alone?: boolean; context?: AssistantReport; files?: TakenFiles };

/** All the bar can do, without a place or a look of its own. A theme can lay it out as it likes. */
export function useAsk({
  open,
  scope,
  onLeave,
  home = 'search',
  first = null,
  resumes,
  card = false,
}: {
  open: boolean;
  scope: AskScope;
  onLeave: () => void;
  /** Where it starts and goes back to. */
  home?: AskView;
  /** The conversation it starts with. */
  first?: string | null;
  /** The conversation it goes to by itself while nobody does anything else here. */
  resumes?: string;
  /** The question to the AI stands below the results, and paired servers come last. */
  card?: boolean;
}) {
  const { user, assistantReady } = useAppContext();
  const client = useQueryClient();
  const refused = useRefusal();
  const navigate = useNavigate();
  const { pathname, search, hash } = useLocation();
  const launch = useAppLauncher();
  const cluster = useContext(ClusterContext);
  const [text, setText] = useState('');
  const [selected, setSelected] = useState(0);
  const [view, setView] = useState<AskView>(first ? 'chat' : home);
  const [id, setId] = useState(first);
  const [notice, setNotice] = useState<{ id: string; detail: string }>();
  const [removing, setRemoving] = useState<KnownApp>();
  const [deleting, setDeleting] = useState<string>();
  const [local, setLocal] = useState<AssistantChoice | undefined>(() => savedChoice(user.id));
  const [isPicked, setPicked] = useState(false);
  const [sent, setSent] = useState<SentQuestion & { from: number }>();
  const [wishedMode, setWishedMode] = useState<AssistantMode>();
  const files = useAskFiles();
  const seenPages = useRef<{ of?: string; ids: string[] }>(undefined);
  const ai = assistantReady === true && user.operator === true && scope === 'all';

  const {
    rows: found,
    asks,
    pending,
    nameOf,
    names,
    launchOf,
    appPath,
  } = useAskRows(text, scope, open && view === 'search', open && view === 'chat');
  const conversation = useConversation(ai ? id : null, open);
  const { data, running, show } = conversation;
  const { deciding, setBusy, decide, claim, answer } = useDecisions(id, conversation);
  const status = useQuery({ ...assistantStatus, enabled: open && ai, staleTime: 30_000 });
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
    enabled: open && ai,
    staleTime: 10_000,
    retry: false,
  });

  const go = (path: string) => {
    onLeave();
    if (path === pathname + search + hash) revealDockerCard(hash);
    else void navigate(path);
  };
  const doer = useAskDoing(go);

  const programs = readyPrograms(status.data);
  /** With a default, what was picked by hand holds for one conversation only. */
  const wishes = (from: Pick<AssistantStatus, 'choice' | 'preferred'> | undefined) =>
    from?.preferred ? [isPicked ? local : undefined, data?.choice, from.preferred, from.choice] : [local, data?.choice, from?.choice];
  const choice = usableChoice(programs, wishes(status.data));
  useEffect(() => {
    if (status.data) saveOffer(user.id, status.data);
  }, [status.data, user.id]);
  const isKnown = choice !== undefined;
  const last = useMemo(() => (isKnown ? undefined : savedOffer(user.id)), [isKnown, user.id]);
  const missing = ai
    ? status.isError
      ? status.error.message
      : (status.data?.unavailable ??
        (status.data && !choice
          ? (status.data.programs.find(({ chosen }) => chosen)?.hint ?? 'Choose in the settings which AI tool of this server answers.')
          : undefined))
    : undefined;

  const messages = data?.messages ?? [];
  const queued = data?.queued ?? [];
  const ask = useMutation({
    meta: { invalidates: false },
    mutationFn: async ({ question, conversation: into, context, files: taken }: Question) => {
      if (!choice) throw new Error(missing ?? 'The AI tools are still loading. Try again.');
      const ids = await taken?.ids();
      const answered = requestJson('/api/assistant/messages', {
        body: {
          ...(into ? { conversation: into } : {}),
          ...(context ? { context } : {}),
          ...choiceOf(choice),
          mode: context ? 'ask' : mode,
          text: question,
          ...(ids?.length ? { files: ids } : {}),
        },
        timeout: 30_000,
        refused,
      }) as Promise<AssistantConversation>;
      return answered;
    },
    onSuccess: (next, { alone }) => {
      show(next);
      setId(next.id);
      if (alone && reported.current) reported.current.id = next.id;
      keepConversation('unseen', user.id, next.id);
      setSent((now) => now && { ...now, text: '', files: [] });
      void client.invalidateQueries({ queryKey: listKey });
    },
    onError: (_error, { question, files: taken }) => {
      reported.current = undefined;
      setSent(undefined);
      taken?.giveBack();
      setText((now) => now || question);
      void client.invalidateQueries({ queryKey: assistantKey });
    },
  });
  // An error can hold words of an app, so its conversation starts with the mode that asks about everything.
  const mode = wishedMode ?? data?.mode ?? (ask.variables?.context && !id ? 'ask' : (status.data?.mode ?? last?.mode ?? 'ask'));
  const stop = useMutation({
    meta: { invalidates: false },
    mutationFn: () => requestJson(`/api/assistant/conversations/${id}/stop`, { method: 'POST', timeout: 20_000, refused }),
    onSuccess: () => void conversation.refetch(),
  });
  const changeMode = useMutation({
    meta: { invalidates: false },
    mutationFn: async (next: AssistantMode) => {
      const isNew = (next === 'full' && !status.data?.allowsFull) || (next === 'unattended' && !status.data?.allowsUnattended);
      if (isNew) await requestJson(`/api/assistant/${next}`, { body: { allow: true }, timeout: 20_000, refused });
      if (id)
        show(
          (await requestJson(`/api/assistant/conversations/${id}/mode`, { method: 'PUT', body: { mode: next }, refused })) as AssistantConversation,
        );
    },
    onMutate: (next) => {
      const before = wishedMode;
      setWishedMode(next);
      return before;
    },
    onError: (_error, _next, before) => setWishedMode(before),
    onSettled: () => client.invalidateQueries({ queryKey: assistantStatus.queryKey }),
  });
  const compact = useMutation({
    meta: { invalidates: false },
    mutationFn: () =>
      requestJson(`/api/assistant/conversations/${id}/compact`, { method: 'POST', timeout: 30_000, refused }) as Promise<AssistantConversation>,
    onSuccess: show,
  });
  const release = useMutation({
    meta: { invalidates: false },
    mutationFn: ({ message, how }: { message: AssistantQueued; how: 'send' | 'steer' | 'remove' }) =>
      requestJson(`/api/assistant/conversations/${id}/queued/${message.id}${how === 'remove' ? '' : `/${how}`}`, {
        method: how === 'remove' ? 'DELETE' : 'POST',
        timeout: how === 'steer' ? 150_000 : 30_000,
        refused,
      }) as Promise<AssistantConversation>,
    onMutate: ({ message }) => setBusy(message.id, true),
    onSuccess: (next, { message, how }) => {
      show(next);
      if (how !== 'remove') return;
      setText((now) => now || message.text);
      if (message.files?.length) files.putBack(message.files);
    },
    onError: () => void conversation.refetch(),
    onSettled: (_data, _error, { message }) => setBusy(message.id, false),
  });
  const reveal = async (name: string) =>
    (
      (await requestJson(`/api/assistant/conversations/${id}/secrets/${encodeURIComponent(name)}/reveal`, { method: 'POST', refused })) as {
        value: string;
      }
    ).value;
  const remove = useMutation({
    meta: { invalidates: false },
    mutationFn: (gone: string) => requestJson(`/api/assistant/conversations/${gone}`, { method: 'DELETE', timeout: 20_000, refused }),
    onSuccess: (_answer, gone) => {
      client.removeQueries({ queryKey: [...assistantKey, 'conversation', gone] });
      if (gone === id) setId(null);
      setDeleting(undefined);
      return client.invalidateQueries({ queryKey: listKey });
    },
  });
  const favour = useMutation({
    meta: { invalidates: false },
    mutationFn: (body: AssistantFavourite & { favourite: boolean }) =>
      requestJson('/api/assistant/favourites', { method: 'PUT', body, timeout: 20_000, refused }),
    onMutate: ({ program, model, favourite }) =>
      client.setQueryData(assistantStatus.queryKey, (old) => {
        if (!old) return old;
        const others = (old.favourites ?? []).filter((one) => one.program !== program || one.model !== model);
        return { ...old, favourites: favourite ? [...others, { program, model }] : others };
      }),
    onSettled: () => client.invalidateQueries({ queryKey: assistantStatus.queryKey }),
  });

  const prefer = useMutation({
    meta: { invalidates: false },
    mutationFn: (choice: AssistantChoice | undefined) =>
      requestJson('/api/assistant/preferred', { method: 'PUT', body: choice ? { choice } : {}, timeout: 20_000, refused }),
    onMutate: (preferred) => client.setQueryData(assistantStatus.queryKey, (old) => old && { ...old, preferred }),
    onSettled: () => client.invalidateQueries({ queryKey: assistantStatus.queryKey }),
  });

  const preparation = ai && choice ? { ...choiceOf(choice), mode, conversation: id ?? undefined } : undefined;
  const prepare = useRef(preparation);
  prepare.current = preparation;
  const preparing = preparation && JSON.stringify([preparation.program, preparation.model, preparation.effort, preparation.speed, preparation.mode]);
  useEffect(() => {
    if (open && preparing && prepare.current) prepareAssistant(prepare.current);
  }, [open, preparing]);

  const write = (next: string) => {
    if (next.trim() && !text.trim() && preparation) prepareAssistant(preparation);
    setText(next);
    setNotice(undefined);
    if (view === 'chat') return;
    setView('search');
    setSelected(0);
    ask.reset();
    doer.clear();
  };
  const fresh = () => {
    if (id) dropConversation('unseen', user.id, id);
    setView(home);
    setId(null);
    setPicked(false);
    setSent(undefined);
    setSelected(0);
    setDeleting(undefined);
    ask.reset();
    decide.reset();
    stop.reset();
    changeMode.reset();
    compact.reset();
    release.reset();
  };
  const openConversation = (next: string) => {
    fresh();
    setWishedMode(undefined);
    setId(next);
    setView('chat');
  };
  const busy = ask.isPending || running;
  const resumed = useRef<string>(undefined);
  const mayResume = id === null && !text && !ask.isPending && (home === 'chat' || !open);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Each conversation is taken up once, and one that was left stays left.
  useEffect(() => {
    if (resumes && resumes !== id && !(mayResume && resumed.current !== resumes)) return;
    resumed.current = resumes;
    if (!resumes) return;
    if (resumes !== id) openConversation(resumes);
    else if (data && !running) void conversation.refetch();
  }, [resumes, id, mayResume]);
  const hasFiles = files.list.length > 0;
  /** A file is only of use to the assistant, so with the first one the search becomes a question. */
  const addFiles = (picked: Iterable<File>) => {
    if (!ai || !files.add(picked)) return;
    if (view === 'search') setId(null);
    setView('chat');
    ask.reset();
    doer.clear();
  };
  const removeFile = (key: string) => {
    if (!files.remove(key) && !id && !messages.length) setView(home);
  };
  const send = async (question = text.trim() || (hasFiles ? '' : suggestion)): Promise<boolean> => {
    if (!ai || ask.isPending || files.isBroken || (view === 'chat' && id !== null && !data)) return false;
    const follows = view === 'chat';
    if (!follows) setId(null);
    decide.reset();
    stop.reset();
    compact.reset();
    release.reset();
    setText('');
    if (follows && id && question === '/compact') {
      compact.mutate();
      return true;
    }
    const taken = files.take();
    setSent({ text: question, files: taken.shown, from: follows ? (running && sent ? sent.from : messages.length + queued.length) : 0 });
    setView('chat');
    return ask.mutateAsync({ question, conversation: follows && id ? id : undefined, files: taken }).then(
      () => true,
      () => false,
    );
  };

  const reported = useRef<{ key: string; id?: string }>(undefined);
  const [due, setDue] = useState<Question>();
  /** Sends an error or a question in a conversation of its own. Pressed again while the answer is written, it only goes back there. */
  const report = (question: string, context?: AssistantReport) => {
    const { current: before } = reported;
    const key = JSON.stringify([question, context?.app, context?.taskId, context?.page]);
    const known = before?.id && client.getQueryData<AssistantConversation>([...assistantKey, 'conversation', before.id]);
    if (before?.key === key && (!before.id || (known && known.messages.at(-1)?.state === 'running'))) {
      if (before.id && before.id !== id) openConversation(before.id);
      return;
    }
    reported.current = { key };
    setDue({ question, alone: true, ...(context && { context }) });
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: It goes out once, as soon as there is somebody to ask.
  useEffect(() => {
    if (!due || ask.isPending || !(choice || missing)) return;
    setDue(undefined);
    fresh();
    setWishedMode(undefined);
    setView('chat');
    if (choice) {
      setSent({ text: due.question, files: [], from: 0 });
      ask.mutate(due);
      return;
    }
    reported.current = undefined;
    setText((now) => now || due.question);
  }, [due, ask.isPending, choice, missing]);

  const typed = text.trim();
  const askRow: AskRow = {
    id: 'ask',
    label: typed ? 'Ask' : 'Ask about this server',
    detail: `“${typed || suggestion}”`,
    icon: <OrbisLogo size={21} plain />,
    act: { kind: 'ask' },
  };
  const earlierRow: AskRow = {
    id: 'earlier',
    label: 'Earlier questions',
    detail: list.data?.[0]?.title,
    icon: <IconHistory size={20} aria-hidden="true" />,
    act: { kind: 'earlier' },
  };
  const ordered = [...found.filter(({ place }) => !place), ...found.filter(({ place }) => place)];
  // What the best result offers itself does not stand below it again.
  const offered = typed ? ordered[0]?.actions?.map(({ id }) => id) : undefined;
  const wantsEarlier = ai && Boolean(list.data?.length) && earlierWords.test(typed);
  const rows: AskRow[] =
    view === 'earlier'
      ? (list.data ?? []).map((one) => ({
          id: one.id,
          label: one.title,
          detail: moment(one.updatedAt),
          icon: <IconMessageCircle size={20} aria-hidden="true" />,
          act: { kind: 'conversation', id: one.id },
          side: { label: `Delete ${one.title}`, icon: <IconTrash size={20} aria-hidden="true" />, act: () => setDeleting(one.id) },
        }))
      : (card
          ? [...(wantsEarlier ? [earlierRow] : []), ...ordered.filter(({ id }) => !offered?.includes(id)), ...(ai ? [askRow] : [])]
          : [
              ...(wantsEarlier ? [earlierRow] : []),
              ...(ai && asks && typed ? [askRow] : []),
              ...found,
              ...(ai && !(asks && typed) ? [askRow] : []),
              ...(ai && !typed && list.data?.length ? [earlierRow] : []),
            ]
        ).map((row) => (row.id === notice?.id ? { ...row, detail: notice.detail } : row));
  // Something that only an AI can answer is marked first, although it stands last.
  const start = card && view === 'search' && ai && asks && typed ? rows.length - 1 : 0;
  const at = card ? (start + selected) % Math.max(1, rows.length) : Math.min(selected, Math.max(0, rows.length - 1));
  const mark = (index: number) => setSelected((index - start + rows.length) % Math.max(1, rows.length));

  const act = (row: AskRow) => {
    const { act: todo } = row;
    const acts: { [K in AskAct['kind']]: (one: Extract<AskAct, { kind: K }>) => void } = {
      go: ({ path }) => go(path),
      launch: ({ request, tab }) => {
        if (launch(request, tab)) onLeave();
      },
      link: ({ url }) => {
        window.open(url, '_blank', 'noopener,noreferrer');
        onLeave();
      },
      server: ({ id: server }) => go(`/monitor?${serverParam}=${encodeURIComponent(server)}`),
      copy: ({ text: words }) =>
        void copyText(words).then((copied) => setNotice({ id: row.id, detail: copied ? 'Copied' : 'It could not be copied here' })),
      store: ({ query }) => {
        useAppStoreState.getState().setSearch(query);
        go('/app-store');
      },
      set: ({ set }) => set(),
      do: ({ verb, app }) => {
        if (verb !== 'uninstall') return doer.begin({ verb: verb as Doable, apps: [app] });
        onLeave();
        setRemoving(app);
      },
      'update-all': ({ apps }) => doer.begin({ verb: 'update', apps }),
      ask: () => send(),
      earlier: () => {
        setView('earlier');
        setSelected(0);
      },
      conversation: ({ id: next }) => openConversation(next),
    };
    (acts[todo.kind] as (one: AskAct) => void)(todo);
  };

  // What was done is shown for a moment, then the bar is ready for the next thing.
  const openPage = (page: AssistantPage) => {
    if (typeof page === 'string') return go(`/settings?tab=${pages[page]}`);
    const request = launchOf(page.app);
    if (request && launch(request)) return onLeave();
    go(appPath(page.app) ?? '/apps');
  };
  const openAsked = useRef<(asked: { id: string; page: AssistantPage }[], loading: boolean) => void>(undefined);
  openAsked.current = (asked, loading) => {
    const known = seenPages.current;
    const next = known && known.of === data?.id ? asked.find((one) => !known.ids.includes(one.id)) : undefined;
    if (next && typeof next.page !== 'string' && loading) return;
    seenPages.current = { of: data?.id, ids: asked.map((one) => one.id) };
    if (next && open && view === 'chat') openPage(next.page);
  };
  useEffect(() => {
    if (data)
      openAsked.current?.(
        data.messages.flatMap(({ parts }) => parts.flatMap((part) => (part.type === 'tool' && part.pageRequest) || [])),
        pending,
      );
  }, [data, pending]);

  const over = doer.doing?.stage === 'done';
  const finish = useRef<() => void>(undefined);
  finish.current = () => {
    doer.clear();
    setText('');
    setSelected(0);
  };
  useEffect(() => {
    if (!over) return;
    const timer = window.setTimeout(() => finish.current?.(), 1500);
    return () => window.clearTimeout(timer);
  }, [over]);

  const { doing } = doer;
  const latest = messages.at(-1);
  const waiting = waitingIn(latest);
  const waits = !ask.isPending && waiting.length > 0;
  const pulse = useRingPulse({ id, isActive: busy || waits, latest, problem: ask.error?.message });
  const isRead = open && view === 'chat' && data !== undefined && !busy && !waits;
  useEffect(() => {
    if (isRead && id) dropConversation('unseen', user.id, id);
  }, [isRead, id, user.id]);
  return {
    ai,
    /** Nobody can be asked yet, and this person may change that. */
    couldAsk: !ai && user.operator === true && scope === 'all',
    /** The rows for these words are not complete yet. */
    pending,
    nameOf,
    names,
    /** Opens an app that is ready to be used. */
    openerOf: (app: string) => {
      const request = launchOf(app);
      return request && (() => launch(request) && onLeave());
    },
    text,
    suggestion,
    write,
    view,
    rows,
    selected: at,
    move: (step: number) => rows.length && mark((at + step + rows.length) % rows.length),
    /** The word below the rows when there are none. */
    empty: pending ? 'Reading…' : view === 'earlier' ? (list.isError ? list.error.message : 'No questions yet') : 'Nothing found',
    run: (index = at) => {
      const row = rows[index];
      if (!row) return;
      mark(index);
      act(row);
    },
    act,
    /** Enter: say yes to the question in the row, send, or do the marked row. */
    enter() {
      if (deleting) return remove.mutate(deleting);
      if (doing?.stage === 'asking') return doer.confirm();
      if (doing?.stage === 'working') return;
      if (view === 'chat') return typed || hasFiles ? send() : undefined;
      if (doing) doer.clear();
      const row = rows[at];
      if (row) act(row);
    },
    send,
    report,
    askNow: () => (typed || hasFiles || view === 'search') && send(),
    /** One step back. Says whether there was one. */
    back() {
      if (deleting) setDeleting(undefined);
      else if (doing && doing.stage !== 'working') doer.clear();
      else if (view !== 'search') fresh();
      else return false;
      return true;
    },
    fresh,
    earlier: () => {
      setView('earlier');
      setSelected(0);
    },
    hasEarlier: Boolean(list.data?.length),
    conversations: list.data,
    listProblem: list.error?.message,
    current: id,
    title: data?.title,
    /** Something was read, so there is something to say about it. */
    isLoaded: data !== undefined || ask.isPending,
    openConversation,
    askDelete: setDeleting,
    /** What Enter does goes to an AI. */
    usesAi: ai && (view === 'chat' || (rows[at]?.id === 'ask' && (typed !== '' || view === 'search'))) && !doing,
    working: busy,
    /** The next word is up to the person. */
    waits,
    waiting,
    step: busy && !waits ? (card && latest && currentStep(latest, nameOf)) || stepOf(latest) : undefined,
    lit: busy && !waits,
    ring: { state: waits ? ('waits' as const) : busy ? ('works' as const) : undefined, pulse },
    sent: sent && (sent.text || sent.files.length) ? sent : undefined,
    files: files.list,
    addFiles,
    removeFile,
    /** Nothing more can go along. */
    isFull: files.isFull,
    /** There is something to send, and nothing stands in its way. */
    canSend: Boolean(typed || hasFiles) && !files.isBroken,
    /** An empty conversation that a file opened. */
    isBare: view === 'chat' && hasFiles && !id && !messages.length && !sent && !ask.error,
    /** When the last question was asked. */
    since: messages.filter(({ role }) => role === 'person').at(-1)?.at,
    from: sent?.from ?? Number.POSITIVE_INFINITY,
    messages,
    queued,
    context: view === 'chat' ? data?.context : undefined,
    compact: () => compact.mutate(),
    compacting: compact.isPending || (data?.messages.at(-1)?.parts.some((part) => part.type === 'compaction' && part.state === 'running') ?? false),
    sendNow: (message: AssistantQueued) => release.mutate({ message, how: 'send' }),
    /** Hands a waiting question to the answer that is being written. */
    steer: running && data?.steerable ? (message: AssistantQueued) => release.mutate({ message, how: 'steer' }) : undefined,
    takeBack: (message: AssistantQueued) => release.mutate({ message, how: 'remove' }),
    deciding,
    decide: (action: AssistantAction, confirm: boolean, always?: boolean) => decide.mutate({ action, confirm, always }),
    claim,
    answer,
    reveal,
    mode,
    allowsFull: status.data?.allowsFull === true,
    allowsUnattended: status.data?.allowsUnattended === true,
    paired: Boolean(cluster?.data?.others?.length),
    chooseMode: async (next: AssistantMode) => {
      const warning = (next === 'full' || next === 'unattended') && mode !== next ? modeWarnings[next] : undefined;
      if (!warning || (await sureInAnyTheme({ title: warning.title, warnings: [warning.text], yes: warning.allow }))) changeMode.mutate(next);
    },
    stop: () => stop.mutate(),
    stopping: stop.isPending,
    problem: (
      ask.error ??
      decide.error ??
      stop.error ??
      changeMode.error ??
      compact.error ??
      release.error ??
      (id && !running ? conversation.error : null)
    )?.message,
    loading: view === 'chat' && id !== null && !data && !conversation.isError,
    missing,
    openPage,
    openSettings: () => go('/settings?tab=integrations&setting=assistant'),
    doing,
    yes: doer.confirm,
    no: doer.clear,
    removing,
    removed: () => setRemoving(undefined),
    deleting: deleting ? list.data?.find((one) => one.id === deleting) : undefined,
    deleteProblem: remove.error?.message,
    deleteYes: () => deleting && remove.mutate(deleting),
    deleteNo: () => {
      setDeleting(undefined);
      remove.reset();
    },
    programs: last?.programs ?? programs,
    choice,
    /** The choice, or the last one known while nothing can be chosen. */
    shown: choice ?? usableChoice(last?.programs ?? [], wishes(last)),
    choose: (next: AssistantChoice) => {
      setLocal(next);
      setPicked(true);
      saveChoice(user.id, next);
    },
    favourites: status.data?.favourites ?? [],
    favour: favour.mutate,
    preferred: status.data?.preferred,
    prefer: prefer.mutate,
    /** Closing leaves an answer running. What is over makes room for the next question. */
    closed() {
      setText('');
      files.clear();
      setNotice(undefined);
      setSelected(0);
      setDeleting(undefined);
      if (doing?.stage !== 'working') doer.clear();
      if (!busy && !waits) fresh();
    },
  };
}
export type Ask = ReturnType<typeof useAsk>;
