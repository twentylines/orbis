import type { ViewAction, ViewNode } from '@runtipi/common/schemas/template-view';
import { createElement, Fragment, type ReactNode } from 'react';
import { AppLogo } from '@/components/app-logo/app-logo';
import { Button } from '@/components/ui/Button';
import { drawBlock } from './blocks';
import './template-view.css';

type Part = Extract<ViewNode, { type: 'part' }>;
/** What only the page of a theme has: something to choose from. */
export type PageNode = Extract<ViewNode, { type: 'tabs' | 'table' | 'choices' }>;
export type Scene = Extract<ViewNode, { type: 'scene' }>;
/** What stands behind a template. A widget knows its assets and actions, a theme adds the modules, slots and parts of its pages. */
export type TemplateHost = {
  /** The address of a file in the folder. */
  asset: (path: string) => string | undefined;
  /** Answers what a click does, or nothing when the action cannot be done here. Its button is then left out. */
  press: (action: ViewAction) => (() => void) | undefined;
  /** Whether it opens what is open already. Its button is then the chosen one. */
  current?: (action: ViewAction) => boolean;
  /** Whether a button that cannot be pressed now is drawn grey instead of being left out. */
  grey?: (action: ViewAction) => boolean;
  module?: (node: Extract<ViewNode, { type: 'module' }>) => ReactNode;
  /** Draws a named picture, such as the icon of a page. Without an answer it is the logo of an app. */
  picture?: (name: string, alt: string, classes: string[]) => ReactNode | undefined;
  slot?: (node: Extract<ViewNode, { type: 'slot' }>) => ReactNode;
  /** Scenes beside each other play one after the other. */
  scenes?: (scenes: Scene[]) => ReactNode;
  input?: (node: Extract<ViewNode, { type: 'input' }>) => ReactNode;
  /** Draws parts that need more than their place, for example a window button of the taskbar. */
  part?: (node: Part, children: ReactNode) => ReactNode | undefined;
  page?: (node: PageNode) => ReactNode;
};

/** The checker turns the class names of a template into this attribute, so they never meet the classes of Orbis. */
export const own = (classes: readonly string[] = []): Record<`data-${string}`, string> => (classes.length ? { 'data-own': classes.join(' ') } : {});

const kindOf = (node: ViewNode) => (node.type === 'part' ? (node.block?.kind ?? (node.name === 'chart' ? 'line' : undefined)) : undefined);
const reaches = (node: ViewNode): boolean => ['fill', 'line'].includes(kindOf(node) ?? '') || ('children' in node && node.children.some(reaches));
/** What a style asks about the inside of a part. Asking with `:has()` makes a browser style every widget again after any change of the page. */
export function layoutMarks(nodes: readonly ViewNode[], name = 'widget.body') {
  if (name === 'columns') return { 'data-edges': nodes.some(reaches) || undefined };
  if (name !== 'widget.body' && name !== 'column') return {};
  return {
    'data-filled': nodes.some((node) => kindOf(node) === 'fill') || undefined,
    'data-paired': (name === 'widget.body' && nodes.filter((node) => node.type === 'part' && node.name === 'group').length > 1) || undefined,
  };
}

function drawPart(node: Part, children: ReactNode, host: TemplateHost) {
  const drawn = host.part?.(node, children);
  if (drawn !== undefined) return drawn;
  const press = node.press && host.press(node.press);
  const grey = Boolean(node.press && !press && host.grey?.(node.press));
  const chosen: Record<string, string> = node.press && host.current?.(node.press) ? { 'aria-current': 'page' } : {};
  const block = drawBlock(node, { ...own(node.classes), ...chosen }, children, press, grey);
  if (block !== undefined) return block;
  if (node.press) {
    return press || grey ? (
      <Button
        type="button"
        part={node.name}
        data-action={node.press.action}
        {...own(node.classes)}
        {...chosen}
        onClick={press}
        disabled={grey || undefined}
      >
        {children}
      </Button>
    ) : null;
  }
  if (node.name === 'progress') {
    const percent = node.percent ?? null;
    const busy = node.percent === undefined;
    return (
      <div
        part="progress"
        className="template-progress"
        {...own(node.classes)}
        role="progressbar"
        aria-label={busy ? 'In progress' : percent === null ? 'Not known' : `${Math.round(percent)}%`}
        aria-busy={busy || undefined}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent === null ? undefined : Math.round(percent)}
      >
        <span part="progress.bar" style={busy ? undefined : { inlineSize: `${percent ?? 0}%` }} />
      </div>
    );
  }
  return (
    <div part={node.name} {...layoutMarks(node.children, node.name)} {...own(node.classes)}>
      {children}
    </div>
  );
}

function draw(node: ViewNode, host: TemplateHost): ReactNode {
  switch (node.type) {
    case 'text':
      return node.text;
    case 'module':
      return host.module?.(node);
    case 'slot':
      return host.slot?.(node);
    case 'input':
      return host.input?.(node);
    case 'scene':
      return (
        <div {...own(node.classes)}>
          <TemplateView nodes={node.children} host={host} />
        </div>
      );
    case 'tabs':
    case 'table':
    case 'choices':
      return host.page?.(node);
    case 'part':
      return drawPart(node, <TemplateView nodes={node.children} host={host} />, host);
    default: {
      if (!node.image)
        return createElement(
          node.tag,
          { ...own(node.classes), ...(node.percent !== undefined && { style: { '--orbis-value': node.percent ?? 0 } }) },
          <TemplateView nodes={node.children} host={host} />,
        );
      const { src, alt } = node.image;
      if (!src.startsWith('assets/'))
        return host.picture?.(src, alt, node.classes) ?? <AppLogo urn={src} size={32} alt={alt} own={node.classes.join(' ')} />;
      const address = host.asset(src);
      return address ? <img src={address} alt={alt} {...own(node.classes)} draggable={false} /> : null;
    }
  }
}

/** Draws a template that was checked and filled in before. It adds no markup of its own and never sees the author's text as HTML. */
export function TemplateView({ nodes, host }: { nodes: readonly ViewNode[]; host: TemplateHost }) {
  const scenes = host.scenes ? nodes.filter((node) => node.type === 'scene') : [];
  return nodes.map((node) => {
    if (scenes.length && node.type === 'scene') return node === scenes[0] ? <Fragment key="scenes">{host.scenes?.(scenes)}</Fragment> : null;
    return <Fragment key={node.key}>{draw(node, host)}</Fragment>;
  });
}
