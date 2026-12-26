import { useEffect, useRef, useState } from 'react';
import { dashboardFetch } from '@/lib/dashboard-session-transport';

/** Files of a theme are only read with a session, so a picture comes in through a request of its own. */
export function ThemePicture({ url }: { url: string }) {
  const [source, setSource] = useState<string | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    let made: string | undefined;
    dashboardFetch(url, { credentials: 'same-origin', signal: controller.signal })
      .then((response) => (response.ok ? response.blob() : null))
      .then((blob) => {
        if (!blob || controller.signal.aborted) return;
        made = URL.createObjectURL(blob);
        setSource(made);
      })
      .catch(() => undefined);
    return () => {
      controller.abort();
      if (made) URL.revokeObjectURL(made);
    };
  }, [url]);
  return <div className="theme-picture">{source ? <img src={source} alt="" /> : null}</div>;
}

export function Pictures({ name, urls }: { name: string; urls: string[] }) {
  const strip = useRef<HTMLElement>(null);
  const [current, setCurrent] = useState(0);
  const show = (index: number) => {
    setCurrent(index);
    if (strip.current) strip.current.scrollLeft = index * strip.current.clientWidth;
  };
  return (
    <div className="theme-gallery">
      <section
        ref={strip}
        className="theme-gallery-strip"
        aria-label={`Pictures of ${name}`}
        onScrollEnd={({ currentTarget: { scrollLeft, clientWidth } }) => clientWidth && setCurrent(Math.round(scrollLeft / clientWidth))}
      >
        {urls.map((url) => (
          <ThemePicture key={url} url={url} />
        ))}
      </section>
      {urls.length > 1 ? (
        <div className="theme-gallery-choices">
          {urls.map((url, index) => (
            <button key={url} type="button" aria-label={`Picture ${index + 1}`} aria-pressed={index === current} onClick={() => show(index)}>
              <ThemePicture url={url} />
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
