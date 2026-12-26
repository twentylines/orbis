import { IconBrandOpenai, IconChevronDown, IconSearch, IconSparkles, IconStar, IconStarFilled } from '@tabler/icons-react';
import type { AssistantChoice, AssistantFavourite, AssistantMode, AssistantProgram } from '@runtipi/common/schemas/assistant';
import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import { SelectionGroup } from '@/components/ui/SelectionGroup/SelectionGroup';
import { prefersReducedMotion } from '@/desktop/motion-setting';
import { Spring } from '@/desktop/spring';
import { BackupAccountFields } from '@/modules/system-backups/backup-account-fields';
import { claudeMark } from '@/modules/widgets/provider-marks';
import { effortName, modelsOf, modes, modesFor, providerOf, type UsableChoice } from './ask-models';

export function ProviderMark({ program, size }: { program: string; size: number }) {
  const kind = providerOf(program);
  return (
    <span className="ask-provider" data-provider={kind}>
      {kind === 'claude' ? (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <path d={claudeMark} />
        </svg>
      ) : kind === 'codex' ? (
        <IconBrandOpenai size={size} aria-hidden="true" />
      ) : (
        <IconSparkles size={size} aria-hidden="true" />
      )}
    </span>
  );
}

const nameOf = ({ program, model }: Pick<UsableChoice, 'program' | 'model'>) => (model.id === 'default' ? program.name : model.name);

export function AskModelButton({
  choice,
  mode,
  open,
  buttonRef,
  onOpen,
}: {
  choice: UsableChoice;
  mode: AssistantMode;
  open: boolean;
  buttonRef: RefObject<HTMLButtonElement | null>;
  onOpen: (open: boolean, byKey: boolean) => void;
}) {
  const effort = choice.effort === 'default' ? '' : effortName(choice.effort);
  const free = mode === 'ask' ? '' : (modes.find(({ id }) => id === mode)?.name ?? '');
  return (
    <button
      ref={buttonRef}
      type="button"
      className="ask-pick"
      aria-haspopup="dialog"
      aria-expanded={open}
      aria-label={`Model: ${[nameOf(choice), effort, free].filter(Boolean).join(', ')}`}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        onOpen(!open, false);
      }}
      onClick={(event) => {
        // A press already did it. Only a key or an assistive tool arrives here alone.
        if (event.detail === 0) onOpen(!open, true);
      }}
    >
      <ProviderMark program={choice.program.id} size={18} />
      <span className="ask-pick-name">{nameOf(choice)}</span>
      {effort ? <em>{effort}</em> : null}
      {free ? <em data-mode={mode}>{free}</em> : null}
      <IconChevronDown size={14} stroke={2.6} aria-hidden="true" />
    </button>
  );
}

const bounce = (() => {
  const spring = new Spring(0, 390, 24);
  spring.target = 1;
  const steps = [0];
  for (let index = 0; index < 30; index++) {
    spring.step(0.016);
    steps.push(Number(spring.value.toFixed(4)));
  }
  steps[steps.length - 1] = 1;
  return `linear(${steps.join(',')})`;
})();

/** Opens out of its button and closes back into it. A second press turns it round from where it is. */
function usePour(open: boolean, body: RefObject<HTMLDivElement | null>, button: RefObject<HTMLButtonElement | null>, onGone: () => void) {
  const running = useRef<Animation[]>([]);
  const gone = useRef(onGone);
  gone.current = onGone;
  const before = useRef(false);
  useLayoutEffect(() => {
    const pour = body.current;
    const from = button.current?.getBoundingClientRect();
    if (!pour || !from || before.current === open) return;
    before.current = open;
    if (prefersReducedMotion() || !pour.animate) {
      if (!open) gone.current();
      return;
    }
    const box = pour.parentElement?.getBoundingClientRect() ?? pour.getBoundingClientRect();
    const left = Math.max(0, from.left - box.left);
    const right = Math.max(0, box.right - from.right);
    const small = `inset(0px ${right}px ${Math.max(0, box.height - from.height)}px ${left}px round 13px)`;
    const full = 'inset(0px 0px 0px 0px round 18px)';
    const midway = running.current.some(({ playState }) => playState === 'running');
    const style = getComputedStyle(pour);
    const start = {
      clipPath: midway ? style.clipPath : open ? small : full,
      opacity: midway ? style.opacity : open ? 0 : 1,
      translate: midway && style.translate !== 'none' ? style.translate : open ? '0 -10px' : '0 0',
    };
    for (const animation of running.current) animation.cancel();
    if (open) {
      pour.style.transformOrigin = `${left + from.width / 2}px 0`;
      running.current = [
        pour.animate([start, { opacity: 1, offset: 0.3 }, { clipPath: full, opacity: 1, translate: '0 0' }], {
          duration: 230,
          easing: 'cubic-bezier(.16,1,.3,1)',
        }),
        pour.animate([{ scale: midway ? '1 1' : '.93 .8' }, { scale: '1 1' }], { duration: 480, easing: bounce }),
      ];
      return;
    }
    const leave = pour.animate([start, { opacity: 0.9, offset: 0.45 }, { clipPath: small, opacity: 0, translate: '0 -10px' }], {
      duration: 170,
      easing: 'cubic-bezier(.3,0,.15,1)',
      fill: 'forwards',
    });
    running.current = [leave];
    leave.onfinish = () => gone.current();
  }, [open, body, button]);
}

type Credentials = { password: string; totpCode?: string };
function AllowUnattended({ onAllow }: { onAllow: (credentials: Credentials) => Promise<unknown> }) {
  const id = useId();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  return (
    <form
      className="ask-unattended"
      onSubmit={(event) => {
        event.preventDefault();
        const values = new FormData(event.currentTarget);
        const totpCode = String(values.get('totpCode') ?? '');
        setBusy(true);
        setProblem('');
        onAllow({ password: String(values.get('password') ?? ''), ...(totpCode && { totpCode }) }).catch((error: unknown) => {
          setProblem(error instanceof Error ? error.message : 'That did not work. Try again.');
          setBusy(false);
        });
      }}
    >
      <BackupAccountFields id={id} label="Your password" disabled={busy} />
      {problem ? <p role="alert">{problem}</p> : null}
      <div className="ask-answers">
        <button type="submit" data-yes="" disabled={busy}>
          Allow unattended
        </button>
      </div>
    </form>
  );
}

type Listed = { program: AssistantProgram; model: UsableChoice['model'] };

export function AskModels({
  programs,
  choice,
  mode,
  allowsFull,
  allowsUnattended,
  paired,
  favourites,
  open,
  byKey,
  button,
  onChoose,
  onMode,
  onUnattended,
  onFavourite,
  onClose,
  onGone,
}: {
  programs: readonly AssistantProgram[];
  choice: UsableChoice;
  mode: AssistantMode;
  allowsFull: boolean;
  allowsUnattended: boolean;
  /** Another server is paired with this one. */
  paired: boolean;
  favourites: readonly AssistantFavourite[];
  open: boolean;
  byKey: boolean;
  button: RefObject<HTMLButtonElement | null>;
  onChoose: (choice: AssistantChoice) => void;
  onMode: (mode: AssistantMode) => void;
  onUnattended: (credentials: Credentials) => Promise<unknown>;
  onFavourite: (favourite: AssistantFavourite & { favourite: boolean }) => void;
  onClose: () => void;
  onGone: () => void;
}) {
  const body = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const [tab, setTab] = useState(choice.program.id);
  const [search, setSearch] = useState('');
  const [hot, setHot] = useState(-1);
  const [wants, setWants] = useState<'full' | 'unattended'>();
  const shownMode = wants ?? mode;
  usePour(open, body, button, onGone);
  useEffect(() => {
    if (open && byKey) field.current?.focus({ preventScroll: true });
  }, [open, byKey]);
  useEffect(() => {
    if (open) body.current?.querySelector('.ask-model[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [open]);

  const loved = ({ program, model }: Listed) => favourites.some((one) => one.program === program.id && one.model === model.id);
  const all = programs.flatMap((program) => modelsOf(program).map((model): Listed => ({ program, model })));
  const wanted = search.trim().toLowerCase();
  const list = all.filter((one) =>
    wanted ? `${one.model.name} ${one.program.name}`.toLowerCase().includes(wanted) : tab === 'favourites' ? loved(one) : one.program.id === tab,
  );
  const isChosen = ({ program, model }: Listed) => program.id === choice.program.id && model.id === choice.model.id;
  const pick = ({ program, model }: Listed) => {
    onChoose({ program: program.id, model: model.id, effort: model.efforts.includes(choice.effort) ? choice.effort : 'default' });
    onClose();
  };
  const show = (next: string) => {
    setTab(next);
    setSearch('');
    setHot(-1);
  };
  const keys = (event: KeyboardEvent) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!list.length) return;
      const from = hot >= 0 ? hot : list.findIndex(isChosen);
      const next = (from + (event.key === 'ArrowDown' ? 1 : list.length - 1) + list.length) % list.length;
      setHot(next);
      body.current?.querySelectorAll('.ask-model')[next]?.scrollIntoView({ block: 'nearest' });
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const next = list[hot >= 0 ? hot : 0];
      if (next) pick(next);
    }
  };
  const marked = hot >= 0 ? hot : list.findIndex(isChosen);
  return (
    <div className="ask-models" role="dialog" aria-label="Model" data-open={open || undefined} inert={!open}>
      <div ref={body} className="ask-models-body">
        <div className="ask-models-top">
          <SelectionGroup className="ask-rail" role="tablist" aria-orientation="vertical" aria-label="Where from" data-selection-joined="">
            <button
              type="button"
              role="tab"
              aria-label="Favourites"
              aria-selected={!wanted && tab === 'favourites'}
              onClick={() => show('favourites')}
            >
              <IconStar size={20} aria-hidden="true" />
            </button>
            {programs.map((program) => (
              <button
                key={program.id}
                type="button"
                role="tab"
                aria-label={program.name}
                aria-selected={!wanted && tab === program.id}
                onClick={() => show(program.id)}
              >
                <ProviderMark program={program.id} size={20} />
              </button>
            ))}
          </SelectionGroup>
          <div className="ask-model-side">
            <label className="ask-model-search">
              <IconSearch size={17} aria-hidden="true" />
              <input
                ref={field}
                value={search}
                role="combobox"
                aria-label="Search models"
                aria-expanded="true"
                aria-controls="ask-model-list"
                data-focus-surface="parent"
                aria-activedescendant={marked >= 0 ? `ask-model-${marked}` : undefined}
                placeholder="Search models"
                autoComplete="off"
                spellCheck={false}
                onChange={(event) => {
                  setSearch(event.target.value);
                  setHot(event.target.value.trim() ? 0 : -1);
                }}
                onKeyDown={keys}
              />
            </label>
            <div className="ask-model-list">
              <SelectionGroup key={wanted ? 'search' : tab} id="ask-model-list" role="listbox" aria-label="Models" data-selection-joined="">
                {list.map((one, index) => (
                  <button
                    key={`${one.program.id} ${one.model.id}`}
                    id={`ask-model-${index}`}
                    type="button"
                    role="option"
                    tabIndex={-1}
                    className="ask-model"
                    aria-selected={index === marked}
                    onClick={() => pick(one)}
                  >
                    <ProviderMark program={one.program.id} size={20} />
                    <span className="ask-row-text">
                      <b>{one.model.name}</b>
                      <small>{one.program.name}</small>
                    </span>
                  </button>
                ))}
              </SelectionGroup>
              <div className="ask-stars">
                {list.map((one) => (
                  <button
                    key={`${one.program.id} ${one.model.id}`}
                    type="button"
                    aria-label={`${one.model.name} is a favourite`}
                    aria-pressed={loved(one)}
                    onClick={() => onFavourite({ program: one.program.id, model: one.model.id, favourite: !loved(one) })}
                  >
                    {loved(one) ? <IconStarFilled size={18} aria-hidden="true" /> : <IconStar size={18} aria-hidden="true" />}
                  </button>
                ))}
              </div>
              {list.length ? null : <p>{wanted ? 'No model with this name' : 'Star a model to find it here'}</p>}
            </div>
          </div>
        </div>
        {choice.model.efforts.length ? (
          <div className="ask-effort">
            <span id="ask-effort-label">Effort</span>
            <SelectionGroup className="ask-efforts" role="radiogroup" aria-labelledby="ask-effort-label" data-selection-joined="">
              {choice.model.efforts.map((effort) => (
                // biome-ignore lint/a11y/useSemanticElements: The shared selection follows buttons.
                <button
                  key={effort}
                  type="button"
                  role="radio"
                  aria-checked={choice.effort === effort}
                  data-selection-active={choice.effort === effort}
                  onClick={() => onChoose({ program: choice.program.id, model: choice.model.id, effort })}
                >
                  {effortName(effort)}
                </button>
              ))}
            </SelectionGroup>
          </div>
        ) : null}
        <div className="ask-effort ask-mode">
          <span id="ask-mode-label">Changes</span>
          <SelectionGroup className="ask-efforts" role="radiogroup" aria-labelledby="ask-mode-label" data-selection-joined="">
            {modesFor(paired, mode).map(({ id, name }) => (
              // biome-ignore lint/a11y/useSemanticElements: The shared selection follows buttons.
              <button
                key={id}
                type="button"
                role="radio"
                aria-checked={shownMode === id}
                data-selection-active={shownMode === id}
                onClick={() => {
                  const asks = (id === 'full' && !allowsFull) || (id === 'unattended' && !allowsUnattended) ? id : undefined;
                  setWants(asks);
                  if (!asks) onMode(id);
                }}
              >
                {name}
              </button>
            ))}
          </SelectionGroup>
          <p>{modes.find(({ id }) => id === shownMode)?.about}</p>
          {wants === 'full' ? (
            <div className="ask-answers">
              <button
                type="button"
                data-yes=""
                onClick={() => {
                  setWants(undefined);
                  onMode('full');
                }}
              >
                Allow full access
              </button>
            </div>
          ) : wants === 'unattended' ? (
            <AllowUnattended onAllow={(credentials) => onUnattended(credentials).then(() => setWants(undefined))} />
          ) : null}
        </div>
      </div>
    </div>
  );
}
