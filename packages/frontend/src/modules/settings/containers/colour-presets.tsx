import { colourPresetLabels, type Palette, type PaletteMode, readablePalette } from '@runtipi/common/schemas/colour-palette';
import { automaticName, maximumOwnPresets, maximumPresetName, type OwnPreset } from '@runtipi/common/schemas/colour-presets';
import { type CSSProperties, type RefObject, useRef, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { ActionConfirmationChoices } from '@/components/ui/Dialog/ActionConfirmationChoices';
import { AnchoredDialogContent } from '@/components/ui/Dialog/AnchoredDialogContent';
import { Dialog, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { Input } from '@/components/ui/Input';
import { useDesktopPreferences } from '@/desktop/preferences';
import { type ColourPresets, useColourPresets } from '@/desktop/use-colour-presets';
import { type Choice, More } from '@/modules/themes/library/theme-actions';
import { PaletteEditor } from './palette-editor';

const swatch = (chosen: Palette, mode: PaletteMode) => {
  const { palette } = readablePalette(chosen, mode);
  return { '--swatch-tint': palette.accent, background: palette.surface } as CSSProperties;
};

/** The presets somebody made, beside the built-in ones. Each has its own menu. */
export function OwnPresetCards({ presets }: { presets: ColourPresets }) {
  const card = useRef<HTMLElement | null>(null);
  const [question, setQuestion] = useState<(Question & { open: boolean }) | null>(null);
  const close = () => setQuestion((current) => current && { ...current, open: false });
  return (
    <>
      {presets.presets.map((preset) => (
        <OwnPresetCard
          key={preset.id}
          preset={preset}
          presets={presets}
          onAsk={(kind, button) => {
            card.current = button;
            setQuestion({ kind, preset, open: true });
          }}
        />
      ))}
      <Dialog open={question?.open === true} onOpenChange={(open) => (open ? undefined : close())}>
        {question ? <Ask key={question.kind} question={question} anchor={card} presets={presets} onClose={close} /> : null}
      </Dialog>
    </>
  );
}

function OwnPresetCard({
  preset,
  presets,
  onAsk,
}: {
  preset: OwnPreset;
  presets: ColourPresets;
  onAsk: (kind: 'rename' | 'reset' | 'delete', button: HTMLElement | null) => void;
}) {
  const menu = useRef<HTMLButtonElement>(null);
  const ask = (kind: 'rename' | 'reset' | 'delete') => () => onAsk(kind, menu.current);
  const choices: Choice[] = [
    ['Rename', ask('rename'), 'asks'],
    ...(preset.name === automaticName(preset.base) ? [] : [['Reset colours', ask('reset'), 'asks'] as Choice]),
    ['Delete', ask('delete'), 'asks'],
  ];
  return (
    <div className="appearance-own-preset">
      <button
        type="button"
        part="list.item"
        className="appearance-preset"
        data-own-preset={preset.id}
        aria-pressed={presets.isShown(preset)}
        onClick={() => presets.choose(preset)}
      >
        <span className="appearance-swatch" aria-hidden="true">
          <span style={swatch(preset.light, 'light')} />
          <span style={swatch(preset.dark, 'dark')} />
        </span>
        <strong part="list.item.label">{preset.name}</strong>
        <small part="list.item.detail">From {colourPresetLabels[preset.base]}</small>
      </button>
      <More name={preset.name} button={menu} disabled={false} choices={choices} />
    </div>
  );
}

type Question = { kind: 'new' } | { kind: 'rename' | 'reset' | 'delete'; preset: OwnPreset };

function Ask({
  question,
  anchor,
  presets,
  onClose,
}: {
  question: Question;
  anchor: RefObject<HTMLElement | null>;
  presets: ColourPresets;
  onClose: () => void;
}) {
  const named = question.kind === 'new' || question.kind === 'rename';
  const [name, setName] = useState(question.kind === 'new' ? 'My colours' : question.preset.name);
  const [problem, setProblem] = useState('');
  const run = () => {
    try {
      if (question.kind === 'new') presets.add(name);
      else if (question.kind === 'rename') presets.rename(question.preset, name);
      else if (question.kind === 'reset') presets.reset(question.preset);
      else presets.remove(question.preset);
      onClose();
    } catch (error) {
      setProblem(error instanceof Error ? error.message : 'Nothing was changed. Try again.');
    }
  };
  const original = question.kind === 'new' ? '' : colourPresetLabels[question.preset.base];
  const text = {
    new: ['New preset', 'It starts with the colours you see now.', 'Add'],
    rename: ['Rename preset', '', 'Rename'],
    reset: ['Reset colours?', `The colours of ${original} come back. Your changes are lost.`, 'Reset'],
    delete: [
      `Delete ${question.kind === 'new' ? '' : question.preset.name}?`,
      question.kind !== 'new' && presets.isShown(question.preset) ? `${original} shows instead.` : 'Its colours are lost.',
      'Delete',
    ],
  }[question.kind];
  return (
    <AnchoredDialogContent action inPlace={!named} anchor={anchor} size="sm" data-action-tint={question.kind === 'delete' ? 'warning' : undefined}>
      <DialogHeader>
        <DialogTitle>{text[0]}</DialogTitle>
      </DialogHeader>
      {text[1] ? <DialogDescription>{text[1]}</DialogDescription> : null}
      <ActionConfirmationChoices
        confirmLabel={text[2] ?? 'OK'}
        cancelLabel="Cancel"
        disabled={named && !name.trim()}
        onCancel={onClose}
        onConfirm={run}
      />
      {named ? (
        <form
          part="dialog.body"
          className="orbis-dialog-section colour-preset-name"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            run();
          }}
        >
          <Input
            label="Name"
            value={name}
            maxLength={maximumPresetName}
            autoComplete="off"
            error={problem}
            onChange={(event) => {
              setName(event.target.value);
              setProblem('');
            }}
          />
        </form>
      ) : problem ? (
        <p role="alert">{problem}</p>
      ) : null}
    </AnchoredDialogContent>
  );
}

export function PresetsFull() {
  const { own, isFull } = useColourPresets();
  if (!isFull) return null;
  return (
    <p className="setting-quiet">
      You have {maximumOwnPresets} own presets. Delete one {own ? 'to add another' : 'to change these colours or to add another'}.
    </p>
  );
}

export function NewPreset() {
  const presets = useColourPresets();
  const button = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button ref={button} type="button" variant="outline" disabled={presets.isFull} onClick={() => setOpen(true)}>
        New preset
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <Ask question={{ kind: 'new' }} anchor={button} presets={presets} onClose={() => setOpen(false)} />
      </Dialog>
    </>
  );
}

export function ColourPresetEditor() {
  const { resolvedMode } = useDesktopPreferences();
  const presets = useColourPresets();
  return (
    <div className="colour-preset-editor" inert={!presets.canEdit}>
      <PaletteEditor
        palettes={presets.palettes}
        usual={presets.usual}
        shownMode={resolvedMode}
        source={presets.own?.id ?? presets.name}
        onChange={presets.edit}
      />
    </div>
  );
}
