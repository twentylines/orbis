import { useId, useLayoutEffect, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ErrorBoundary } from 'react-error-boundary';
import { useLook } from './active-look';
import { firstScreenStep, storedLook } from './first-screen/first-screen';
import './theme-box.css';

export type MessageProps = { title: string; text?: string | undefined; children?: ReactNode };

/** Whether something of a theme is there, in use or kept by this browser from the visit before. */
export const useThemed = () => {
  const theme = useLook()?.theme;
  return theme ? !theme.keepsOrbis : storedLook() !== null;
};

function StoredMessage({ box, title, text, children }: MessageProps & { box: string }) {
  const [place, setPlace] = useState<HTMLElement | null>(null);
  const [body] = useState(() => {
    const element = document.createElement('div');
    element.className = 'theme-box-body';
    element.innerHTML = box;
    return element;
  });
  const at = (name: string) => body.querySelectorAll(`[${firstScreenStep}="${name}"]`);
  useLayoutEffect(() => {
    place?.append(body);
  }, [place, body]);
  useLayoutEffect(() => {
    for (const element of at('title')) element.textContent = title;
    for (const element of at('text')) element.textContent = text ?? '';
  });
  const [answers] = at('answers');
  return (
    <div ref={setPlace} className="theme-box-body">
      {answers ? createPortal(children, answers) : null}
    </div>
  );
}

/** Something Orbis has to say in place of a page, in the box a theme asks its questions in. It needs neither a session nor a server. */
export function ThemeBox({ title, text, children }: MessageProps) {
  const theme = useLook()?.theme;
  const stored = theme ? null : storedLook();
  const id = useId();
  const answers = <div part="question.actions">{children}</div>;
  const plain = (
    <>
      <h1 part="question.title">{title}</h1>
      {text ? <p part="question.text">{text}</p> : null}
      {answers}
    </>
  );
  const words = { title, text, children: answers };
  return (
    <section part="question" className="theme-box" aria-labelledby={id}>
      {stored ? <style>{stored.css}</style> : null}
      <span id={id} className="visually-hidden">
        {title}
      </span>
      {theme?.message ? (
        <ErrorBoundary
          key={theme.identity}
          fallback={plain}
          onError={(error) => console.error('The message of this theme broke, so Orbis draws its own.', error)}
        >
          <theme.message {...words} />
        </ErrorBoundary>
      ) : stored?.box ? (
        <StoredMessage box={stored.box} {...words} />
      ) : (
        plain
      )}
    </section>
  );
}
