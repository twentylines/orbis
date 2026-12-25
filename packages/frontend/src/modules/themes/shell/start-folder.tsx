import {
  createContext,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { own } from '@/modules/widgets/template-view';
import { SmallPictures } from './pictures';

type Level = { shown: string | null; show: (folder: string | null) => void };
const LevelContext = createContext<Level>({ shown: null, show: () => undefined });
/** The start menu itself, so that a press in a flyout is still a press in the menu. */
export const FlyoutPlace = createContext<HTMLElement | null>(null);
const patience = 220;

/** One panel of the start menu. At most one of its folders is open. */
export function StartLevel({ children }: { children: (panel: { onPointerOver: (event: PointerEvent<HTMLElement>) => void }) => ReactNode }) {
  const [shown, show] = useState<string | null>(null);
  const waiting = useRef(0);
  useEffect(() => () => window.clearTimeout(waiting.current), []);
  const level = useMemo(
    () => ({
      shown,
      show: (folder: string | null) => {
        window.clearTimeout(waiting.current);
        show(folder);
      },
    }),
    [shown],
  );
  return (
    <LevelContext value={level}>
      {children({
        onPointerOver: ({ target, currentTarget, pointerType }) => {
          if (pointerType === 'touch' || !(target instanceof Element) || !currentTarget.contains(target)) return;
          const entry = target.closest<HTMLElement>('button, input');
          if (!entry) return;
          window.clearTimeout(waiting.current);
          waiting.current = window.setTimeout(() => show(entry.dataset.folder ?? null), patience);
        },
      })}
    </LevelContext>
  );
}

type Size = { width: number; height: number };
/** Beside its folder where there is room, on the other side where there is not, and always inside the screen. */
export function flyoutPlace(folder: Pick<DOMRect, 'left' | 'right' | 'top'>, flyout: Size, view: Size) {
  const right = folder.right + flyout.width <= view.width || folder.left < flyout.width;
  return {
    left: Math.max(0, Math.min(right ? folder.right : folder.left - flyout.width, view.width - flyout.width)),
    top: Math.max(0, Math.min(folder.top, view.height - flyout.height)),
  };
}

export function StartFolder({ classes, words, children }: { classes?: string[]; words: ReactNode; children: ReactNode }) {
  const id = useId();
  const { shown, show } = useContext(LevelContext);
  const place = useContext(FlyoutPlace);
  const folder = useRef<HTMLButtonElement>(null);
  const byKey = useRef(false);
  const open = shown === id;
  return (
    <>
      <button
        ref={folder}
        type="button"
        part="start.folder"
        className="shell-control"
        data-folder={id}
        aria-haspopup="menu"
        aria-expanded={open}
        {...own(classes)}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowRight') return;
          event.preventDefault();
          event.stopPropagation();
          byKey.current = true;
          show(id);
        }}
        onClick={({ detail }) => {
          byKey.current = detail === 0;
          show(open && detail !== 0 ? null : id);
        }}
      >
        {words}
      </button>
      {open && place
        ? createPortal(
            <Flyout
              folder={folder}
              focus={byKey.current}
              close={() => {
                show(null);
                folder.current?.focus();
              }}
            >
              {children}
            </Flyout>,
            place,
          )
        : null}
    </>
  );
}

function Flyout({
  folder,
  focus,
  close,
  children,
}: {
  folder: React.RefObject<HTMLButtonElement | null>;
  focus: boolean;
  close: () => void;
  children: ReactNode;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const [style, setStyle] = useState<CSSProperties>({ opacity: 0 });
  useLayoutEffect(() => {
    const element = panel.current;
    if (!element || !folder.current) return;
    const at = folder.current.getBoundingClientRect();
    const put = () => {
      const bar = folder.current?.closest('.start-menu-place')?.getBoundingClientRect();
      const view = { width: window.innerWidth, height: Math.max(120, bar && bar.top > 0 ? bar.bottom : window.innerHeight) };
      const lines = [...element.children].map((line) => (line as HTMLElement).offsetHeight);
      const edge = element.offsetHeight - element.clientHeight + 8;
      const rows = Math.max(1, Math.floor((view.height - edge) / Math.max(1, ...lines)));
      const columns = Math.ceil(lines.length / rows);
      element.style.gridTemplateRows = `repeat(${columns > 1 ? rows : Math.max(1, lines.length)}, max-content)`;
      setStyle(flyoutPlace(at, { width: element.offsetWidth, height: element.offsetHeight }, view));
    };
    put();
    const watch = new ResizeObserver(put);
    watch.observe(element);
    if (focus) element.querySelector<HTMLElement>('button:not(:disabled), input')?.focus({ preventScroll: true });
    return () => watch.disconnect();
  }, [folder, focus]);
  return (
    <StartLevel>
      {(level) => (
        // biome-ignore lint/a11y/noStaticElementInteractions: the keys belong to the entries inside.
        <div
          ref={panel}
          part="start.flyout"
          className="start-flyout"
          data-panel
          style={style}
          {...level}
          onKeyDown={(event) => {
            if (event.key !== 'ArrowLeft' && event.key !== 'Escape') return;
            if (event.target instanceof HTMLInputElement && event.key === 'ArrowLeft') return;
            event.preventDefault();
            event.stopPropagation();
            close();
          }}
        >
          <SmallPictures>{children}</SmallPictures>
        </div>
      )}
    </StartLevel>
  );
}
