import { useLayoutEffect, useRef } from 'react';
import './interstellar-backdrop.css';

export const interstellarBackdropSource = '/startup/ambient-glow-v1.svg';

export function InterstellarBackdrop({ className = '', variant = 'ambient' }: { className?: string; variant?: 'ambient' | 'nebula' }) {
  const cloudImage = useRef<HTMLImageElement>(null);
  useLayoutEffect(() => {
    if (variant === 'nebula') cloudImage.current?.style.setProperty('--orbis-interstellar-delay', `${-performance.now()}ms`);
  }, [variant]);
  return (
    <div className={`orbis-interstellar ${className}`} data-scene={variant} aria-hidden="true">
      {variant === 'nebula' ? (
        <img ref={cloudImage} src="/startup/interstellar-v1.webp" width={1672} height={941} alt="" fetchPriority="high" decoding="async" />
      ) : null}
    </div>
  );
}
