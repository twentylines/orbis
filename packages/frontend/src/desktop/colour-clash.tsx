import type { ColourPreset } from '@runtipi/common/schemas/colour-palette';
import { mergedChoice, type OwnColours, PresetProblem } from '@runtipi/common/schemas/colour-presets';
import toast from 'react-hot-toast';
import { NoticeAction } from '@/components/notifications/notice-action';

export type ColoursKept = { preset: ColourPreset; colours: OwnColours };
const id = 'colour-clash';

/** `kept` has every change made here. `shown` leaves those out that somebody else made differently. */
export function joinedChoice(start: ColoursKept, mine: ColoursKept, theirs: ColoursKept) {
  try {
    const { clashes, ...kept } = mergedChoice(start, mine, theirs);
    if (!clashes.length) return { kept, shown: kept, clashes };
    const { clashes: _same, ...shown } = mergedChoice(start, theirs, mine);
    return { kept, shown, clashes };
  } catch (error) {
    if (!(error instanceof PresetProblem)) throw error;
    toast.error(error.message, { id, duration: 10_000 });
    const kept = { preset: theirs.preset, colours: theirs.colours };
    return { kept, shown: kept, clashes: [] };
  }
}

/** Two browsers changed the same preset. The one that was saved first shows until somebody says otherwise. */
export function askWhichColours(names: string[], useMine: () => void) {
  const several = names.length > 1;
  toast(
    <>
      <p>
        {names.map((name) => `“${name}”`).join(' and ')} {several ? 'were' : 'was'} also changed somewhere else. You now see{' '}
        {several ? 'those colours' : 'that version'}.
      </p>
      <NoticeAction
        onClick={() => {
          toast.dismiss(id);
          useMine();
        }}
      >
        Use mine
      </NoticeAction>
    </>,
    { id, duration: Number.POSITIVE_INFINITY },
  );
}
