import { IconBrandOpenai, IconSparkles } from '@tabler/icons-react';
import { providerOf } from '@/modules/ask/ask-models';
import { claudeMark } from './provider-marks';

/** The drawing of each mark fills its box, so that the gaps around it are the ones that are seen. */
export function ProviderMark({ program, size }: { program: string; size: number }) {
  const kind = providerOf(program);
  return (
    <span className="ask-provider" data-provider={kind}>
      {kind === 'claude' ? (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <path d={claudeMark} />
        </svg>
      ) : kind === 'codex' ? (
        <IconBrandOpenai size={size} viewBox="1.65 1.65 20.7 20.7" aria-hidden="true" />
      ) : (
        <IconSparkles size={size} viewBox="2 2.5 19 19" aria-hidden="true" />
      )}
    </span>
  );
}
