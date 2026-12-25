import clsx from 'clsx';
import type React from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkBreaks from 'remark-breaks';
import remarkGfm from 'remark-gfm';
import rehypeRaw from 'rehype-raw';
import rehypeSanitize from 'rehype-sanitize';
import './markdown.css';

type Element = { type: string; tagName?: string; properties?: Record<string, unknown>; children?: Element[] };
const names: Record<string, { part: string } | undefined> = {
  a: { part: 'link' },
  hr: { part: 'divider' },
  table: { part: 'table' },
  thead: { part: 'table.head' },
  tr: { part: 'row' },
  th: { part: 'table.cell' },
  td: { part: 'table.cell' },
  pre: { part: 'code' },
};

function nameElements({ children = [] }: Element, parent?: string) {
  for (const child of children) {
    const { tagName = '' } = child;
    if (Object.hasOwn(names, tagName) && !(tagName === 'tr' && parent === 'thead')) child.properties = { ...child.properties, ...names[tagName] };
    nameElements(child, tagName);
  }
}
const nameParts = () => (tree: Element) => nameElements(tree);

const MarkdownTable = ({ children, part }: { children?: React.ReactNode; part?: string }) => (
  // biome-ignore lint/a11y/noNoninteractiveTabindex: Keyboard users need focus to scroll wide tables with arrow keys.
  <section className="orbis-markdown-table" aria-label="Table" tabIndex={0}>
    <table part={part}>{children}</table>
  </section>
);

const MarkdownCodeBlock = ({ children, part }: { children?: React.ReactNode; part?: string }) => (
  // biome-ignore lint/a11y/noNoninteractiveTabindex: Wide code blocks need native keyboard scrolling.
  <section className="orbis-markdown-code" tabIndex={0} aria-label="Code block">
    <pre part={part}>{children}</pre>
  </section>
);

/** Loads and opens nothing, so that text written by an AI cannot send anything away. */
const passive: Components = {
  img: ({ alt }) => <>{alt}</>,
  a: ({ href, children }) => (
    <>
      {children}
      {href && children !== href ? ` (${href})` : null}
    </>
  ),
};

export const Markdown: React.FC<{ content: string; className: string; tabIndex?: number; label?: string; isPassive?: boolean }> = ({
  content,
  className,
  tabIndex,
  label,
  isPassive,
}) => {
  const rendered = (
    <ReactMarkdown
      remarkPlugins={[remarkBreaks, remarkGfm]}
      rehypePlugins={isPassive ? [nameParts] : [rehypeRaw, rehypeSanitize, nameParts]}
      skipHtml={isPassive}
      components={{ table: MarkdownTable, pre: MarkdownCodeBlock, ...(isPassive ? passive : {}) }}
    >
      {content}
    </ReactMarkdown>
  );
  if (label) {
    return (
      <section className={clsx('markdown', className)} tabIndex={tabIndex} aria-label={label}>
        {rendered}
      </section>
    );
  }
  return <div className={clsx('markdown', className)}>{rendered}</div>;
};
