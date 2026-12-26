import type { FormatValue, ViewNode } from '@runtipi/common/schemas/template-view';
import { viewText } from '@runtipi/common/schemas/template-view';
import { givenText, readGiven, type Given, type ViewInput } from '@runtipi/common/schemas/theme/view-inputs';
import { IconCheck } from '@tabler/icons-react';
import { type CSSProperties, type KeyboardEvent, type ReactNode, useEffect, useId, useRef, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Range } from '@/components/ui/Range/Range';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/Select/Select';
import { SelectionGroup } from '@/components/ui/SelectionGroup/SelectionGroup';
import { Switch } from '@/components/ui/Switch/Switch';

type Kept = { given: Record<string, Given>; sentAt?: number };
const kept = new Map<string, Kept>();

/** What was set in a view stays while the page is open, also when the conversation was closed in between. */
export function useGiven(id: string, at: number, inputs: Record<string, ViewInput>) {
  const [{ given, sentAt }, setState] = useState<Kept>(() => kept.get(id) ?? { given: {} });
  const now = Object.fromEntries(
    Object.entries(inputs).map(([name, input]): [string, Given] => {
      const before = given[name];
      const isTyped = input.kind !== 'slider' && input.kind !== 'switch' && input.kind !== 'choice';
      const fits = isTyped ? typeof before === 'string' : !readGiven(input, before).problem;
      return [name, fits && before !== undefined ? before : (input.value ?? '')];
    }),
  );
  const keep = (next: Kept) => {
    kept.set(id, next);
    setState(next);
  };
  return {
    now,
    isSent: sentAt === at,
    change: (name: string, value: Given) => keep({ given: { ...now, [name]: value } }),
    setSent: (isSent: boolean) => keep({ given: now, ...(isSent && { sentAt: at }) }),
  };
}

export function askedIn(nodes: readonly ViewNode[]): { names: string[]; button?: string } {
  const names: string[] = [];
  let button: string | undefined;
  const walk = (list: readonly ViewNode[]) => {
    for (const node of list) {
      if (node.type === 'input') names.push(node.name);
      if (node.type === 'part' && node.press?.action === 'send')
        button = [node.block?.label, viewText(node.children)].filter(Boolean).join(' ').replace(/\s+/g, ' ');
      if ('children' in node) walk(node.children);
    }
  };
  walk(nodes);
  return { names, ...(button && { button }) };
}

export function SendButton({ isSent, children }: { isSent: boolean; children: ReactNode }) {
  const sent = useRef<HTMLOutputElement>(null);
  const before = useRef(isSent);
  useEffect(() => {
    if (isSent && !before.current && document.activeElement === document.body) sent.current?.focus({ preventScroll: true });
    before.current = isSent;
  }, [isSent]);
  if (!isSent)
    return (
      <Button type="submit" intent="primary" className="ask-send">
        {children}
      </Button>
    );
  return (
    <output className="ask-sent" ref={sent} tabIndex={-1}>
      <IconCheck size={18} stroke={2.8} aria-hidden="true" />
      Sent
    </output>
  );
}

const fitsInRow = (options: readonly string[]) => options.length <= 5 && Math.max(...options.map(({ length }) => length)) * options.length <= 32;
const steps: Record<string, number> = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 };

export function AskInput({
  input,
  given,
  format,
  isSent,
  isTried,
  onChange,
}: {
  input: ViewInput;
  given: Given;
  format: FormatValue;
  isSent: boolean;
  isTried: boolean;
  onChange: (value: Given) => void;
}) {
  const id = useId();
  const [isLeft, setLeft] = useState(false);
  const [dragging, setDragging] = useState(false);
  const { kind, label } = input;
  const words = givenText(input, given, format);
  if (isSent)
    return words ? (
      <div part="fact" className="ask-given">
        <span part="fact.label">{label}</span> <span part="fact.value">{words}</span>
      </div>
    ) : null;
  if (kind === 'switch')
    return (
      <Switch
        className="ask-input ask-input-switch"
        label={<span>{label}</span>}
        checked={given === true}
        onCheckedChange={(checked) => onChange(checked)}
      />
    );

  const labelId = `${id}-label`;
  const { problem } = readGiven(input, given);
  const said = isTried || (isLeft && given !== '') ? problem : undefined;
  const name = (
    <>
      {label}
      {input.optional ? <small> (optional)</small> : null}
    </>
  );
  const row = (control: ReactNode, isWide: boolean, named: ReactNode) => (
    <div part="form.row" className="ask-input" data-wide={isWide || undefined} data-invalid={said ? true : undefined}>
      {named}
      {control}
      {said ? (
        <p part="form.problem" id={`${id}-problem`} role="alert">
          {said}
        </p>
      ) : null}
    </div>
  );
  if (kind === 'slider')
    return row(
      <Range
        id={id}
        min={input.min}
        max={input.max}
        step={input.step}
        value={Number(given)}
        dragging={dragging}
        aria-valuetext={words}
        onPointerDown={() => setDragging(true)}
        onPointerUp={() => setDragging(false)}
        onPointerCancel={() => setDragging(false)}
        onChange={(event) => onChange(Number(event.target.value))}
      />,
      true,
      <div className="ask-input-top">
        <label part="form.label" htmlFor={id}>
          {name}
        </label>
        <output htmlFor={id}>{words}</output>
      </div>,
    );
  if (kind === 'choice') {
    const options = input.options.map((option) => ({ option, text: givenText(input, option, format) }));
    const texts = options.map(({ text }) => text);
    const isRow = fitsInRow(texts);
    const move = (event: KeyboardEvent<HTMLElement>) => {
      const step = steps[event.key];
      if (!step) return;
      event.preventDefault();
      const at = (input.options.indexOf(given as never) + step + options.length) % options.length;
      onChange(options[at]?.option ?? given);
      event.currentTarget.querySelectorAll<HTMLElement>('[role="radio"]')[at]?.focus();
    };
    return row(
      isRow ? (
        <SelectionGroup className="ask-efforts ask-segments" role="radiogroup" aria-labelledby={labelId} data-selection-joined="" onKeyDown={move}>
          {options.map(({ option, text }) => (
            // biome-ignore lint/a11y/useSemanticElements: The shared selection follows buttons.
            <button
              key={text}
              part="button"
              type="button"
              role="radio"
              aria-checked={option === given}
              data-state={option === given ? 'active' : 'inactive'}
              data-selection-active={option === given}
              tabIndex={option === given ? 0 : -1}
              onClick={() => onChange(option)}
            >
              {text}
            </button>
          ))}
        </SelectionGroup>
      ) : (
        <Select value={String(given)} onValueChange={(next) => onChange(input.options.find((option) => String(option) === next) ?? given)}>
          <SelectTrigger id={id} aria-labelledby={`${labelId} ${id}-value`}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {options.map(({ option, text }) => (
              <SelectItem key={text} value={String(option)}>
                {text}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      ),
      isRow || Math.max(...texts.map(({ length }) => length)) > 16,
      <span part="form.label" id={labelId}>
        {name}
      </span>,
    );
  }
  const unit = kind === 'number' ? input.unit : undefined;
  const field = (
    <input
      id={id}
      part="field"
      className="form-control"
      type={kind}
      value={String(given)}
      autoComplete="off"
      aria-invalid={said ? true : undefined}
      aria-describedby={[unit && `${id}-unit`, said && `${id}-problem`].filter(Boolean).join(' ') || undefined}
      aria-required={!input.optional}
      onChange={(event) => onChange(event.target.value)}
      onBlur={() => setLeft(true)}
      {...(kind === 'text'
        ? { maxLength: input.length, placeholder: input.placeholder }
        : {
            min: input.min,
            max: input.max,
            ...(kind === 'number' && {
              step: input.step ?? 'any',
              inputMode: (input.min ?? -1) >= 0 ? ('decimal' as const) : undefined,
              // Scrolling past it must not change the number.
              onWheel: (event) => event.currentTarget.blur(),
            }),
          })}
    />
  );
  return row(
    unit ? (
      <span className="ask-unit" style={{ '--unit': unit.length } as CSSProperties}>
        {field}
        <span id={`${id}-unit`}>{unit}</span>
      </span>
    ) : (
      field
    ),
    kind === 'text',
    <label part="form.label" htmlFor={id}>
      {name}
    </label>,
  );
}
