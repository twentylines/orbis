import {
  IconAlertTriangle,
  IconChevronDown,
  IconHandStop,
  IconLockOpen,
  IconMoon,
  IconSearch,
  IconShieldCheck,
  IconSparkles,
  IconStar,
  IconStarFilled,
} from '@tabler/icons-react';
import type { AssistantChoice, AssistantFavourite, AssistantMode, AssistantProgram } from '@runtipi/common/schemas/assistant';
import { useEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import { SelectionGroup } from '@/components/ui/SelectionGroup/SelectionGroup';
import { ProviderMark } from '@/modules/widgets/provider-mark';
import { effortName, modelsOf, modes, modesFor, nameOf, type UsableChoice } from './ask-models';
import { usePour } from './use-pour';

export function AskModelButton({
  choice,
  mode,
  open,
  disabled,
  buttonRef,
  onOpen,
}: {
  /** Missing until the AI tools were read for the first time. */
  choice: UsableChoice | undefined;
  mode: AssistantMode;
  open: boolean;
  disabled: boolean;
  buttonRef: RefObject<HTMLButtonElement | null>;
  onOpen: (open: boolean, byKey: boolean) => void;
}) {
  const name = choice && nameOf(choice);
  const effort = !choice || choice.effort === 'default' ? '' : effortName(choice.effort);
  const free = mode === 'ask' ? '' : (modes.find(({ id }) => id === mode)?.name ?? '');
  return (
    <button
      ref={buttonRef}
      type="button"
      className="ask-pick"
      disabled={disabled}
      aria-haspopup="dialog"
      aria-expanded={open}
      aria-label={name ? `Model: ${[name, effort, free].filter(Boolean).join(', ')}` : 'Model'}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        if (!disabled) onOpen(!open, false);
      }}
      onClick={(event) => {
        // A press already did it. Only a key or an assistive tool arrives here alone.
        if (event.detail === 0) onOpen(!open, true);
      }}
    >
      <ProviderMark program={choice?.program.id ?? ''} size={18} />
      <span className="ask-pick-model">
        <span>{name ?? 'Model'}</span>
        {effort ? <em>{effort}</em> : null}
      </span>
      {free ? <em data-mode={mode}>{free}</em> : null}
      <IconChevronDown width={10} height={6} viewBox="4.5 7.5 15 9" stroke={2.6} aria-hidden="true" />
    </button>
  );
}

const warnings = {
  full: {
    title: 'It works without asking',
    text: 'It can change and delete apps on this server by itself. Repairs and commands as root still ask you.',
    allow: 'Allow full access',
  },
  unattended: {
    title: 'It works without asking, on all your servers',
    text: 'It can change and delete apps here and on paired servers by itself, also while you are away. Repairs and commands as root still ask you.',
    allow: 'Allow unattended',
  },
};
/** Unfolds under the list the first time one of these is chosen, and keeps its words while it folds away. */
function ModeWarning({ wants, onAllow, onCancel }: { wants: keyof typeof warnings | undefined; onAllow: () => void; onCancel: () => void }) {
  const [shown, setShown] = useState(wants);
  if (wants && wants !== shown) setShown(wants);
  if (!shown) return null;
  const { title, text, allow } = warnings[shown];
  return (
    <div className="ask-warning-room" data-open={Boolean(wants) || undefined} inert={!wants}>
      <div>
        <div key={shown} className="ask-warning" role="alert">
          <IconAlertTriangle size={20} aria-hidden="true" />
          <div>
            <b>{title}</b>
            <p>{text}</p>
            <div className="ask-answers">
              <button type="button" data-yes="" onClick={onAllow}>
                {allow}
              </button>
              <button type="button" onClick={onCancel}>
                Cancel
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

const modeIcons = { ask: IconHandStop, auto: IconSparkles, full: IconLockOpen, unattended: IconMoon };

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
  const [isChanging, setIsChanging] = useState(false);
  const shownMode = wants ?? mode;
  const ModeIcon = isChanging ? IconShieldCheck : modeIcons[mode];
  const foldModes = () => {
    setWants(undefined);
    setIsChanging(false);
  };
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
  const pick = ({ program, model }: Listed, stays = false) => {
    onChoose({ program: program.id, model: model.id, effort: model.efforts.includes(choice.effort) ? choice.effort : 'default' });
    setHot(-1);
    if (!stays) onClose();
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
    <div part="popover" className="ask-models" role="dialog" aria-label="Model" data-open={open || undefined} inert={!open}>
      <div ref={body} className="ask-models-body">
        <div
          className="ask-models-top"
          data-efforts={choice.model.efforts.length ? '' : undefined}
          data-folded={isChanging || undefined}
          inert={isChanging}
        >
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
                    onClick={() => pick(one, one.model.efforts.length > 0)}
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
          <div className="ask-effort">
            {choice.model.efforts.length ? (
              <>
                <span id="ask-effort-label">Effort</span>
                <SelectionGroup
                  key={`${choice.program.id} ${choice.model.id}`}
                  className="ask-levels"
                  role="radiogroup"
                  aria-orientation="vertical"
                  aria-labelledby="ask-effort-label"
                  data-selection-joined=""
                >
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
                      <span>{effortName(effort)}</span>
                    </button>
                  ))}
                </SelectionGroup>
              </>
            ) : null}
          </div>
        </div>
        <div className="ask-mode">
          <button
            type="button"
            className="ask-mode-now"
            aria-expanded={isChanging}
            aria-controls="ask-mode-more"
            aria-label={`Changes: ${modes.find(({ id }) => id === mode)?.name}`}
            onClick={() => (isChanging ? foldModes() : setIsChanging(true))}
          >
            <ModeIcon key={isChanging ? 'changing' : mode} size={18} aria-hidden="true" />
            <span key={isChanging ? 'what' : `${mode} name`}>{isChanging ? 'Changes' : modes.find(({ id }) => id === mode)?.name}</span>
            <IconChevronDown size={16} stroke={2.4} aria-hidden="true" />
          </button>
          <div id="ask-mode-more" className="ask-mode-more" data-open={isChanging || undefined} inert={!isChanging}>
            <div>
              <SelectionGroup className="ask-modes" role="radiogroup" aria-orientation="vertical" aria-label="Changes" data-selection-joined="">
                {modesFor(paired, mode).map(({ id, name, about }) => {
                  const Icon = modeIcons[id];
                  return (
                    // biome-ignore lint/a11y/useSemanticElements: The shared selection follows buttons.
                    <button
                      key={id}
                      type="button"
                      role="radio"
                      aria-label={name}
                      aria-description={about}
                      aria-checked={shownMode === id}
                      data-selection-active={shownMode === id}
                      onClick={() => {
                        const asks = (id === 'full' && !allowsFull) || (id === 'unattended' && !allowsUnattended) ? id : undefined;
                        setWants(asks);
                        if (asks) return;
                        onMode(id);
                        setIsChanging(false);
                      }}
                    >
                      <Icon size={18} aria-hidden="true" />
                      <span>
                        <b>{name}</b>
                        <small>{about}</small>
                      </span>
                    </button>
                  );
                })}
              </SelectionGroup>
              <ModeWarning
                wants={wants}
                onAllow={() => {
                  if (wants) onMode(wants);
                  foldModes();
                }}
                onCancel={() => setWants(undefined)}
              />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
