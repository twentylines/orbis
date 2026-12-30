import { usePreloadedMarkdown } from '@/components/markdown/late-markdown';
import { IconArrowUp, IconHistory, IconMessagePlus, IconPlayerStopFilled, IconTrash } from '@tabler/icons-react';
import { useContext, useEffect, useId, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { Button } from '@/components/ui/Button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/Select/Select';
import { Follow } from '@/desktop/ask-follow';
import { usePageFrame } from '@/desktop/page-frame';
import { usePageArrangement, type PageModule } from '@/desktop/page-modules';
import { useWindowVisible, WindowVisibilityContext } from '@/desktop/window-visibility';
import { isComposingInput } from '@/lib/keyboard-input';
import { ConfirmDialog } from '@/modules/app/components/dialogs/confirm-dialog';
import { rememberFirst } from '@/modules/themes/first-address';
import { openAssistant } from '../assistant/assistant-access';
import { AskChat } from './ask-chat';
import { contextShare, contextWords } from './ask-context';
import { AskFileStrip, AttachGlyph, useFileDrop, useFilePicker } from './ask-files';
import { choiceOf, effortName, modelsOf, modesFor, moved, nameOf, sameChoice } from './ask-models';
import { askSections } from './ask-sections';
import { lookAt, onQuestion, takeWish } from './ask-window';
import { Whole } from './ask-whole';
import { useAsk, type Ask } from './use-ask';
import { useResumes } from './use-resumes';
import './ask.css';
import './ask-page.css';

/** The assistant as a page of its own, for themes with windows. In every other look the top bar answers. */
export default function AskPage() {
  return usePageFrame() ? <AskWindow /> : <ToTopBar />;
}

function ToTopBar() {
  const navigate = useNavigate();
  useEffect(() => {
    // The bar listens once the whole page is there.
    const timer = window.setTimeout(() => {
      openAssistant();
      rememberFirst();
      void navigate('/dashboard', { replace: true });
    });
    return () => window.clearTimeout(timer);
  }, [navigate]);
  return null;
}

const stay = () => undefined;

function AskWindow() {
  usePreloadedMarkdown();
  const [params, setParams] = useSearchParams();
  const ask = useAsk({
    open: useWindowVisible(),
    scope: 'all',
    onLeave: stay,
    home: 'chat',
    first: params.get('conversation'),
    resumes: useResumes().first,
  });
  const arrangement = usePageArrangement('assistant');
  const [listed, setListed] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);

  // A window that is loaded again goes on with its conversation.
  const { current } = ask;
  // biome-ignore lint/correctness/useExhaustiveDependencies: The address follows the conversation, not the other way round.
  useEffect(() => {
    if (current !== params.get('conversation')) setParams(current ? { conversation: current } : {}, { replace: true, preventScrollReset: true });
  }, [current]);

  const fill = useRef<() => void>(undefined);
  fill.current = () => {
    const { question, conversation, now, report } = takeWish();
    if (report || (now && question && ask.ai)) {
      ask.report(question, report);
      setListed(false);
    } else if (conversation) {
      if (conversation !== current) ask.openConversation(conversation);
      setListed(false);
    } else if (question) {
      ask.fresh();
      ask.write(question);
      setListed(false);
    }
    field.current?.focus({ preventScroll: true });
  };
  useEffect(() => {
    fill.current?.();
    return onQuestion(() => fill.current?.());
  }, []);

  const isLooked = useContext(WindowVisibilityContext) && !listed;
  useEffect(() => {
    if (!current || !isLooked) return;
    lookAt(current);
    return () => lookAt(undefined);
  }, [current, isLooked]);

  const { waits } = ask;
  const call = usePageFrame()?.callFor;
  const before = useRef({ waits, working: ask.working });
  useEffect(() => {
    const { current: last } = before;
    if ((waits && !last.waits) || (last.working && !ask.working)) call?.();
    before.current = { waits, working: ask.working };
  }, [waits, ask.working, call]);

  if (!ask.ai)
    return (
      <Whole>
        <Unready text="No AI tool is connected, so there is nobody to ask." openSettings={ask.openSettings} />
      </Whole>
    );

  const open = (id: string) => {
    ask.openConversation(id);
    setListed(false);
    field.current?.focus({ preventScroll: true });
  };
  const fresh = ask.current || ask.messages.length || ask.problem ? ask.fresh : undefined;
  const draw: Record<(typeof askSections)[number]['id'], () => ReturnType<PageModule['render']>> = {
    conversation: () => <Conversation ask={ask} />,
    question: () => <Question ask={ask} field={field} />,
    model: () => <Model ask={ask} />,
    effort: () => (
      <>
        <Effort ask={ask} />
        <Speed ask={ask} />
      </>
    ),
    history: () => <History ask={ask} open={open} />,
  };
  const modules = askSections.map(
    ({ id, label }): PageModule => ({
      id,
      label,
      headed: true,
      available: id !== 'effort' || Boolean(ask.shown?.model.efforts.length || ask.shown?.model.speeds?.length),
      render: draw[id],
    }),
  );
  const missing = ask.missing ? <Unready text={ask.missing} openSettings={ask.openSettings} /> : null;
  if (arrangement)
    return (
      <arrangement.View
        modules={modules}
        above={missing}
        actions={{ 'new-conversation': fresh, 'stop-answer': ask.working && !ask.stopping ? ask.stop : undefined }}
        values={{
          'assistant.title': ask.title,
          'assistant.working': ask.working,
          'assistant.model': ask.shown && nameOf(ask.shown),
          'assistant.company': ask.shown?.program.company,
        }}
      />
    );
  return (
    <Whole>
      {missing}
      {listed ? <History ask={ask} open={open} /> : <Conversation ask={ask} />}
      <Question ask={ask} field={field} />
      <div className="ask-page-tools">
        <Model ask={ask} />
        <Effort ask={ask} />
        <Button type="button" size="icon" aria-label="Earlier questions" aria-pressed={listed} onClick={() => setListed(!listed)}>
          <IconHistory size={20} aria-hidden="true" />
        </Button>
        <Button
          type="button"
          size="icon"
          aria-label="New question"
          disabled={!fresh}
          onClick={() => {
            fresh?.();
            setListed(false);
            field.current?.focus({ preventScroll: true });
          }}
        >
          <IconMessagePlus size={20} aria-hidden="true" />
        </Button>
      </div>
    </Whole>
  );
}

function Unready({ text, openSettings }: { text: string; openSettings: () => void }) {
  return (
    <div part="notice" className="ask-unready" data-level="warning">
      <p part="notice.text">{text}</p>
      <Button type="button" onClick={openSettings}>
        Open settings
      </Button>
    </div>
  );
}

function Conversation({ ask }: { ask: Ask }) {
  const [end] = useState(() => new Follow());
  const content = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const scroller = content.current?.parentElement;
    if (!content.current || !scroller || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => end.toEnd(scroller));
    observer.observe(content.current);
    return () => observer.disconnect();
  }, [end]);
  // What somebody just asked is always in view.
  if (ask.sent) end.on = true;
  const empty = !ask.messages.length && !ask.sent && !ask.problem;
  return (
    <div className="ask-room" onScroll={({ currentTarget }) => end.moved(currentTarget)}>
      <div ref={content}>
        {empty ? (
          <p part="empty" className="ask-hint">
            {ask.loading ? 'Loading…' : 'Ask about this server, or let it install and set up an app.'}
          </p>
        ) : (
          <AskChat
            messages={ask.messages}
            queued={ask.queued}
            running={ask.working}
            sent={ask.sent}
            from={Number.POSITIVE_INFINITY}
            deciding={ask.deciding}
            problem={ask.problem}
            nameOf={ask.nameOf}
            names={ask.names}
            openerOf={ask.openerOf}
            onPage={ask.openPage}
            onDecide={ask.decide}
            onClaim={ask.claim}
            onAnswer={ask.answer}
            onSend={ask.sendNow}
            onSteer={ask.steer}
            onReply={ask.send}
            onTakeBack={ask.takeBack}
            reveal={ask.reveal}
          />
        )}
      </div>
    </div>
  );
}

function Question({ ask, field }: { ask: Ask; field: RefObject<HTMLTextAreaElement | null> }) {
  const canSend = Boolean(ask.canSend && ask.choice && !ask.loading);
  const hasFiles = ask.files.length > 0;
  const addFiles = (files: Iterable<File>) => {
    ask.addFiles(files);
    field.current?.focus({ preventScroll: true });
  };
  const picker = useFilePicker(addFiles);
  const { over, drop, onPaste } = useFileDrop(addFiles, ask.ai);
  const send = () => canSend && ask.askNow();
  const keys = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Enter' || event.shiftKey || isComposingInput(event.nativeEvent)) return;
    if (window.matchMedia('(pointer: coarse)').matches) return;
    event.preventDefault();
    send();
  };
  return (
    <form
      className="ask-compose"
      {...drop}
      onSubmit={(event) => {
        event.preventDefault();
        send();
      }}
    >
      {hasFiles ? <AskFileStrip files={ask.files} onRemove={ask.removeFile} /> : null}
      {picker.field}
      <Button type="button" size="icon" aria-label="Add files" disabled={ask.isFull} onClick={picker.open}>
        <AttachGlyph size={20} aria-hidden="true" />
      </Button>
      <textarea
        ref={field}
        part="field"
        className="form-control"
        aria-label="Your question"
        placeholder={over ? 'Drop to add' : ask.messages.length ? 'Ask something else' : 'Ask something'}
        rows={1}
        maxLength={8000}
        value={ask.text}
        onChange={(event) => ask.write(event.target.value)}
        onKeyDown={keys}
        onPaste={onPaste}
      />
      {ask.working && !ask.text.trim() && !hasFiles ? (
        <Button type="button" size="icon" aria-label="Stop" disabled={ask.stopping} onClick={ask.stop}>
          <IconPlayerStopFilled size={20} aria-hidden="true" />
        </Button>
      ) : (
        <Button type="submit" size="icon" intent="primary" aria-label="Send" disabled={!canSend}>
          <IconArrowUp size={20} aria-hidden="true" />
        </Button>
      )}
    </form>
  );
}

function Model({ ask }: { ask: Ask }) {
  return (
    <>
      <ModelChoice ask={ask} />
      <Preferred ask={ask} />
      <Mode ask={ask} />
      <Context ask={ask} />
    </>
  );
}

function Context({ ask: { context, working, compact } }: { ask: Ask }) {
  const [open, setOpen] = useState(false);
  if (!context) return null;
  return (
    <>
      <Button type="button" disabled={working} onClick={() => setOpen(true)}>
        Context {contextShare(context)}
      </Button>
      <ConfirmDialog
        title="Compact this conversation?"
        intent="primary"
        submitLabel="Compact"
        size="sm"
        isOpen={open}
        onClose={() => setOpen(false)}
        onConfirm={() => {
          setOpen(false);
          compact();
        }}
      >
        {contextWords(context)} tokens are in use. The AI gets a summary of the older messages, and you still see everything.
      </ConfirmDialog>
    </>
  );
}

/** Full access is only given in the settings or in the top bar, where it is explained. */
function Mode({ ask: { mode, allowsFull, allowsUnattended, paired, chooseMode, choice } }: { ask: Ask }) {
  return (
    <Select value={mode} disabled={!choice} onValueChange={(next) => chooseMode(next as typeof mode)}>
      <SelectTrigger fitContent aria-label="Changes">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {modesFor(paired && allowsUnattended, mode)
          .filter(({ id }) => id !== 'full' || allowsFull || mode === 'full')
          .map(({ id, name }) => (
            <SelectItem key={id} value={id}>
              {name}
            </SelectItem>
          ))}
      </SelectContent>
    </Select>
  );
}

function ModelChoice({ ask: { programs, choice, shown, choose, working } }: { ask: Ask }) {
  const id = useId();
  const all = programs.flatMap((program) => modelsOf(program).map((model) => ({ program, model, key: `${program.id} ${model.id}` })));
  return (
    <Select
      value={shown ? `${shown.program.id} ${shown.model.id}` : ''}
      disabled={working || !choice}
      onValueChange={(key) => {
        const next = all.find((one) => one.key === key);
        if (next && choice) choose(moved(choice, next.program, next.model));
      }}
    >
      <SelectTrigger fitContent id={id} aria-label="Model">
        <SelectValue placeholder="Model" />
      </SelectTrigger>
      <SelectContent>
        {all.map(({ program, model, key }) => (
          <SelectItem key={key} value={key}>
            {model.id === 'default' ? program.name : programs.length > 1 ? `${model.name} (${program.name})` : model.name}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

function Effort({ ask: { choice, shown, choose, working } }: { ask: Ask }) {
  const id = useId();
  if (!shown?.model.efforts.length) return null;
  return (
    <Select value={shown.effort} disabled={working || !choice} onValueChange={(effort) => choose(choiceOf(shown, { effort }))}>
      <SelectTrigger fitContent id={id} aria-label="Effort">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {['default', ...shown.model.efforts.filter((effort) => effort !== 'default')].map((effort) => (
          <SelectItem key={effort} value={effort}>
            {effort === 'default' ? 'Usual effort' : effortName(effort)}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

function Speed({ ask: { choice, shown, choose, working } }: { ask: Ask }) {
  if (!shown?.model.speeds?.length) return null;
  return (
    <Select
      value={shown.speed?.id ?? 'default'}
      disabled={working || !choice}
      onValueChange={(speed) => choose(choiceOf(shown, { speed: speed === 'default' ? undefined : speed }))}
    >
      <SelectTrigger fitContent aria-label="Speed">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="default">Usual speed</SelectItem>
        {shown.model.speeds.map(({ id, name }) => (
          <SelectItem key={id} value={id}>
            {name}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

function Preferred({ ask: { choice, preferred, prefer } }: { ask: Ask }) {
  if (!choice) return null;
  const isDefault = sameChoice(preferred, choiceOf(choice));
  return (
    <Button type="button" aria-pressed={isDefault} onClick={() => prefer(isDefault ? undefined : choiceOf(choice))}>
      {isDefault ? 'Default' : 'Make default'}
    </Button>
  );
}

const moment = (at: number) => new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

function History({ ask, open }: { ask: Ask; open: (id: string) => void }) {
  return (
    <div className="ask-room">
      {ask.conversations?.length ? (
        <ul className="ask-history">
          {ask.conversations.map(({ id, title, updatedAt }) => (
            <li key={id}>
              <button type="button" part="list.item" aria-current={id === ask.current || undefined} onClick={() => open(id)}>
                <strong part="list.item.label">{title}</strong>
                <small part="list.item.detail">{moment(updatedAt)}</small>
              </button>
              <Button type="button" size="icon" aria-label={`Delete ${title}`} onClick={() => ask.askDelete(id)}>
                <IconTrash size={20} aria-hidden="true" />
              </Button>
            </li>
          ))}
        </ul>
      ) : (
        <p part="empty" className="ask-hint">
          {ask.listProblem ?? (ask.conversations ? 'No questions yet' : 'Loading…')}
        </p>
      )}
      <ConfirmDialog
        title="Delete this conversation?"
        submitLabel="Delete"
        intent="danger"
        size="sm"
        isOpen={ask.deleting !== undefined}
        onClose={ask.deleteNo}
        onConfirm={ask.deleteYes}
      >
        {ask.deleteProblem ?? 'It is deleted from this server. The AI company may keep what was sent to it.'}
      </ConfirmDialog>
    </div>
  );
}
