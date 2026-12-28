import type { PageName as Pages } from '@runtipi/common/schemas/theme/registry';
import { IconChevronLeft } from '@tabler/icons-react';
import { useEffect, useId, useRef } from 'react';
import { useLocation } from 'react-router';
import { Button } from '@/components/ui/Button';
import { useDockBack } from './dock-back';
import { usePageFrame } from './page-frame';
import { usePageArrangement, type PageArrangement, type PageArrangementProps, type PageModule } from './page-modules';

type PageName = Pages | 'app';

export type Shown = { arrangement: PageArrangement | null; alone: string | null };

/** In an address: shows a module as Orbis draws it, although the theme has a drawing of its own for it. */
export const wholeModule = 'whole';

/** What a theme or a window of its own shows of a page. Null in the look of Orbis: the page then draws its own arrangement. */
export function useShownModules(page: PageName, current: string | null): Shown | null {
  const only = usePageFrame()?.only;
  const arrangement = usePageArrangement(page);
  const whole = new URLSearchParams(useLocation().search).get(wholeModule) === current;
  if (only !== undefined) return { arrangement: null, alone: only };
  return (
    arrangement && {
      arrangement,
      alone: current !== null && (whole || !(arrangement.shows(current) || arrangement.covers?.(current))) ? current : null,
    }
  );
}

/** Whether the contents of a module are in view, so that nothing is read for the others. */
export const showsModule = ({ arrangement, alone }: Shown, id: string) => (alone === null ? arrangement?.shows(id) === true : alone === id);

export function ShownModules({
  page,
  shown: { arrangement, alone },
  modules,
  current,
  open,
  back,
  address,
  app,
  actions,
  values,
}: Pick<PageArrangementProps, 'address' | 'app' | 'actions' | 'values'> & {
  page: PageName;
  shown: Shown;
  modules: readonly PageModule[];
  current: string | null;
  open: (id: string) => void;
  back: { label: string; run: () => void };
}) {
  const title = useId();
  const section = useRef<HTMLElement>(null);
  const windowed = usePageFrame()?.only !== undefined;
  const drawn = usePageArrangement(`${page as Pages}.${alone ?? ''}`);
  const whole = new URLSearchParams(useLocation().search).get(wholeModule) === alone;
  const docked = useDockBack(alone !== null && !windowed ? back.label : null, back.run);
  useEffect(() => {
    if (alone !== null && !windowed && document.activeElement === document.body) section.current?.focus({ preventScroll: true });
  }, [alone, windowed]);
  if (alone === null)
    return arrangement ? <arrangement.View modules={modules} current={current} open={open} {...{ address, app, actions, values }} /> : null;
  const module = modules.find(({ id, available }) => available && id === alone);
  if (drawn && module && !whole) return <drawn.View modules={modules} current={null} open={open} about={alone} {...{ actions, values }} />;
  return (
    <>
      {windowed || docked ? null : (
        <Button variant="ghost" className="module-back" onClick={back.run}>
          <IconChevronLeft size={18} aria-hidden="true" />
          {back.label}
        </Button>
      )}
      {module ? (
        <section
          ref={section}
          part="section"
          data-page-focus-align="managed"
          data-module={module.id}
          data-page={`${page}.${module.id}`}
          tabIndex={-1}
          {...(module.headed || windowed ? { 'aria-label': module.label } : { 'aria-labelledby': title })}
        >
          {module.headed || windowed ? null : (
            <h2 part="section.title" id={title}>
              {module.label}
            </h2>
          )}
          {module.render()}
        </section>
      ) : (
        <p part="empty">This is not available here.</p>
      )}
    </>
  );
}
