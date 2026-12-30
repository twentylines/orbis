import {
  IconAlertTriangle,
  IconBolt,
  IconBoltFilled,
  IconChevronDown,
  IconCircle,
  IconCircleCheckFilled,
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
import { useQueries } from '@tanstack/react-query';
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type RefObject } from 'react';
import { prefersReducedMotion } from '@/desktop/motion-setting';
import { SelectionGroup } from '@/components/ui/SelectionGroup/SelectionGroup';
import { assistantLimits } from '@/modules/assistant/assistant-access';
import { ProviderMark } from '@/modules/widgets/provider-mark';
import { choiceOf, modeWarnings, effortName, modelsOf, moved, sameChoice, modes, modesFor, nameOf, type UsableChoice } from './ask-models';
import { Turning } from './ask-turning';
import { AskUsage, limitsFor } from './ask-usage';
import { usePour } from './use-pour';

/** It stays while it folds away, with what it showed last. */
function AskSpeed({ choice, onChoose }: { choice: UsableChoice; onChoose: (choice: AssistantChoice) => void }) {
  const last = useRef<UsableChoice>(undefined);
  const has = Boolean(choice.model.speeds?.length);
  const [isReady, setReady] = useState(has);
  if (has) last.current = choice;
  // Drawn folded for one frame first, so that it has something to grow from.
  useLayoutEffect(() => {
    if (has === isReady) return;
    if (!has) return setReady(false);
    const frame = requestAnimationFrame(() => setReady(true));
    return () => cancelAnimationFrame(frame);
  }, [has, isReady]);
  const shown = last.current;
  if (!shown) return <div className="ask-speed-room" inert />;
  const { speed, model } = shown;
  return (
    <div className="ask-speed-room" inert={!has || !isReady}>
      <div className="ask-speed">
        <span className="ask-speed-bolt" data-lit={speed ? '' : undefined} aria-hidden="true">
          <IconBolt size={18} />
          <IconBoltFilled size={18} />
        </span>
        <Turning>{speed?.about || 'Speed'}</Turning>
        <SelectionGroup role="radiogroup" aria-orientation="horizontal" aria-label="Speed" data-selection-joined="">
          {[undefined, ...(model.speeds ?? [])].map((one, index) => (
            // biome-ignore lint/a11y/useSemanticElements: The shared selection follows buttons.
            <button
              key={one?.id ?? 'usual'}
              type="button"
              role="radio"
              aria-description={one?.about}
              aria-checked={speed?.id === one?.id}
              data-selection-active={speed?.id === one?.id}
              style={{ '--at': index + 1 } as CSSProperties}
              onClick={() => onChoose(choiceOf(shown, { speed: one?.id }))}
            >
              <span>{one?.name ?? 'Standard'}</span>
            </button>
          ))}
        </SelectionGroup>
      </div>
    </div>
  );
}

/** Goes the way it came. */
function Bolt({ lit }: { lit: boolean }) {
  const [stays, setStays] = useState(lit);
  if (lit && !stays) setStays(true);
  if (!lit && (!stays || prefersReducedMotion())) return null;
  return <IconBoltFilled size={14} aria-hidden="true" data-leaves={lit ? undefined : ''} onAnimationEnd={lit ? undefined : () => setStays(false)} />;
}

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
      aria-label={name ? `Model: ${[name, effort, choice?.speed?.name, free].filter(Boolean).join(', ')}` : 'Model'}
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
        <Bolt lit={Boolean(choice?.speed)} />
      </span>
      {free ? <em data-mode={mode}>{free}</em> : null}
      <IconChevronDown width={10} height={6} viewBox="4.5 7.5 15 9" stroke={2.6} aria-hidden="true" />
    </button>
  );
}

/** Unfolds under the list the first time one of these is chosen, and keeps its words while it folds away. */
function ModeWarning({ wants, onAllow, onCancel }: { wants: keyof typeof modeWarnings | undefined; onAllow: () => void; onCancel: () => void }) {
  const [shown, setShown] = useState(wants);
  if (wants && wants !== shown) setShown(wants);
  if (!shown) return null;
  const { title, text, allow } = modeWarnings[shown];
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
  preferred,
  onPrefer,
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
  /** What new conversations start with. */
  preferred: AssistantChoice | undefined;
  onPrefer: (choice: AssistantChoice | undefined) => void;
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
  const readings = useQueries({ queries: programs.map(({ id }) => ({ ...assistantLimits(id), enabled: open })) });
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
  const isDefault = sameChoice(preferred, choiceOf(choice));
  const shown = (!wanted && programs.find(({ id }) => id === tab)) || choice.program;
  const reading = readings[programs.findIndex(({ id }) => id === shown.id)];
  const limits = reading?.data && limitsFor(reading.data.limits, shown.id === choice.program.id ? choice.model.name : '', Date.now());
  const showsUsage = limits ? limits.length > 0 : reading?.isFetching;
  const isChosen = ({ program, model }: Listed) => program.id === choice.program.id && model.id === choice.model.id;
  const pick = ({ program, model }: Listed, stays = false) => {
    onChoose(moved(choice, program, model));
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
          data-usage={showsUsage || undefined}
          data-speeds={choice.model.speeds?.length ? '' : undefined}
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
                      <small>
                        {preferred?.program === one.program.id && preferred.model === one.model.id ? 'Default · ' : ''}
                        {one.program.name}
                      </small>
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
                      onClick={() => onChoose(choiceOf(choice, { effort }))}
                    >
                      <span>{effortName(effort)}</span>
                    </button>
                  ))}
                </SelectionGroup>
              </>
            ) : null}
          </div>
          {showsUsage ? <AskUsage program={shown} limits={limits} /> : null}
          <AskSpeed choice={choice} onChoose={onChoose} />
        </div>
        <div className="ask-mode">
          <div className="ask-foot" data-alone={isChanging || undefined}>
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
            <button
              type="button"
              className="ask-default"
              aria-pressed={isDefault}
              aria-label={`${nameOf(choice)} is the default`}
              inert={isChanging}
              onClick={() => onPrefer(isDefault ? undefined : choiceOf(choice))}
            >
              {isDefault ? <IconCircleCheckFilled size={18} aria-hidden="true" /> : <IconCircle size={18} aria-hidden="true" />}
              <span>{isDefault ? 'Default' : 'Make default'}</span>
            </button>
          </div>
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
