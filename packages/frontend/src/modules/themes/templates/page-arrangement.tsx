import { createFormat, resolveTemplate, type ViewNode } from '@runtipi/common/schemas/template-view';
import type { TemplateNode } from '@runtipi/common/schemas/theme/template';
import { QueryErrorResetBoundary } from '@tanstack/react-query';
import { useEffect, useId, useMemo, useRef, type ReactNode } from 'react';
import { ErrorBoundary } from 'react-error-boundary';
import { Button } from '@/components/ui/Button';
import type { PageArrangement, PageArrangementProps, PageModule } from '@/desktop/page-modules';
import { useDesktopPreferences } from '@/desktop/preferences';
import { useTemplateActions } from '@/modules/widgets/template-actions';
import { own, TemplateView, type TemplateHost } from '@/modules/widgets/template-view';
import { useThemeScope } from './theme-scope';
import './page-arrangement.css';

type Placement = Extract<TemplateNode, { type: 'module' | 'slot' }>;

const placements = (nodes: readonly (TemplateNode | ViewNode)[]): Placement[] =>
  nodes.flatMap((node) => {
    if (node.type === 'module' || node.type === 'slot') return [node];
    if (node.type === 'part' && node.name === 'progress') return [];
    return 'children' in node ? placements(node.children) : [];
  });

export function useFormat() {
  const { timeFormat } = useDesktopPreferences().preferences.appearance;
  return useMemo(() => createFormat({ hour12: timeFormat === '12h' }), [timeFormat]);
}

/** Turns the checked template of a page into its arrangement. `asset` finds the files of the theme. */
export function createPageArrangement(page: string, nodes: readonly TemplateNode[], asset: TemplateHost['asset']): PageArrangement {
  const inside = new Set(placements(nodes).flatMap((node) => (node.type === 'module' && !node.as ? [node.name] : [])));
  const shows = (id: string) => inside.has(`${page}.${id}`);

  function View({ modules, current, open }: PageArrangementProps) {
    const root = useRef<HTMLDivElement>(null);
    const scope = useThemeScope(nodes);
    const format = useFormat();
    const { press, question } = useTemplateActions();
    const view = resolveTemplate(nodes, scope, format);
    const available = modules.filter((module) => module.available);
    const drawn = placements(view);
    const there = new Set(drawn.flatMap((node) => (node.type === 'module' ? [node.name] : [])));
    const rest = available.filter(({ id }) => !there.has(`${page}.${id}`));
    const byName = new Map(available.map((module) => [`${page}.${module.id}`, module]));
    const more = <More key="more" page={page} modules={rest} current={current} open={open} />;
    const hasSlot = drawn.some((node) => node.type === 'slot' && node.name === 'more');
    useEffect(() => {
      if (!current) return;
      const target = root.current?.querySelector<HTMLElement>(`section[data-module="${CSS.escape(current)}"]`);
      target?.scrollIntoView({ block: 'start' });
      target?.focus({ preventScroll: true });
    }, [current]);
    return (
      <div ref={root} className="page-arrangement">
        <TemplateView
          nodes={view}
          host={{
            asset,
            press,
            module: ({ name, as, classes }) => {
              const module = byName.get(name);
              if (!module) return null;
              return as && open ? (
                <Entry module={module} view={as} open={open} classes={classes} />
              ) : (
                <Contents page={page} module={module} classes={classes} />
              );
            },
            slot: () => more,
          }}
        />
        {hasSlot ? null : more}
        {question}
      </div>
    );
  }
  return { View, shows };
}

function Entry({ module, view, open, classes }: { module: PageModule; view: string; open: (id: string) => void; classes?: string[] }) {
  const { id, label, description, Icon, disabled } = module;
  return (
    <button type="button" part="category" data-module={id} data-view={view} disabled={disabled} {...own(classes)} onClick={() => open(id)}>
      {Icon ? (
        <span part="category.icon" aria-hidden="true">
          <Icon size={view === 'icon' ? 32 : 20} stroke={1.75} />
        </span>
      ) : null}
      <span className="page-entry-text">
        <strong part="category.label">{label}</strong>
        {description ? <small part="category.detail">{description}</small> : null}
      </span>
    </button>
  );
}

function Contents({ page, module, classes }: { page: string; module: PageModule; classes?: string[] }) {
  const title = useId();
  return (
    <section
      part="section"
      data-module={module.id}
      data-page={`${page}.${module.id}`}
      tabIndex={-1}
      {...own(classes)}
      {...(module.headed ? { 'aria-label': module.label } : { 'aria-labelledby': title })}
    >
      {module.headed ? null : (
        <h2 part="section.title" id={title}>
          {module.label}
        </h2>
      )}
      <QueryErrorResetBoundary>
        {({ reset }) => (
          <ErrorBoundary
            onReset={reset}
            fallbackRender={({ resetErrorBoundary }) => (
              <output className="desktop-section-unavailable">
                <span>This section could not be loaded.</span>
                <Button onClick={resetErrorBoundary}>Retry</Button>
              </output>
            )}
          >
            {module.render()}
          </ErrorBoundary>
        )}
      </QueryErrorResetBoundary>
    </section>
  );
}

/** Whatever a template leaves out stays within reach here. */
function More({ page, modules, current, open }: PageArrangementProps & { page: string }): ReactNode {
  const title = useId();
  if (!modules.length) return null;
  return (
    <section part="section" className="page-more" aria-labelledby={title}>
      <h2 part="section.title" id={title}>
        More
      </h2>
      <div className="page-more-list">
        {modules.map((module) =>
          open && module.id !== current ? (
            <Entry key={module.id} module={module} view="list" open={open} />
          ) : (
            <Contents key={module.id} page={page} module={module} />
          ),
        )}
      </div>
    </section>
  );
}
