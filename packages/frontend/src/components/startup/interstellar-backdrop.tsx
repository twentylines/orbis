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
        <img
          ref={cloudImage}
          src="/startup/interstellar-v2-1920.webp"
          srcSet="/startup/interstellar-v2-960.webp 960w, /startup/interstellar-v2-1920.webp 1920w, /startup/interstellar-v2-3840.webp 3840w, /startup/interstellar-v2-5120.webp 5120w"
          sizes="(max-aspect-ratio: 16/9) 205vh, 116vw"
          width={1920}
          height={1080}
          alt=""
          fetchPriority="high"
          decoding="async"
        />
      ) : null}
    </div>
  );
}
