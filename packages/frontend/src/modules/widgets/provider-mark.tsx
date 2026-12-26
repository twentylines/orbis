import { IconBrandOpenai, IconSparkles } from '@tabler/icons-react';
import { providerOf } from '@/modules/ask/ask-models';
import { claudeMark } from './provider-marks';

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
