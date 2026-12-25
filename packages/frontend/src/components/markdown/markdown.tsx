import clsx from 'clsx';
import type React from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkBreaks from 'remark-breaks';
import remarkGfm from 'remark-gfm';
import rehypeRaw from 'rehype-raw';
import rehypeSanitize from 'rehype-sanitize';
import './markdown.css';

const MarkdownTable = ({ children }: { children?: React.ReactNode }) => (
  // biome-ignore lint/a11y/noNoninteractiveTabindex: Keyboard users need focus to scroll wide tables with arrow keys.
  <section className="orbis-markdown-table" aria-label="Table" tabIndex={0}>
    <table>{children}</table>
  </section>
);

const MarkdownCodeBlock = ({ children }: { children?: React.ReactNode }) => (
  // biome-ignore lint/a11y/noNoninteractiveTabindex: Wide code blocks need native keyboard scrolling.
  <section className="orbis-markdown-code" tabIndex={0} aria-label="Code block">
    <pre>{children}</pre>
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
      rehypePlugins={isPassive ? [] : [rehypeRaw, rehypeSanitize]}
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
