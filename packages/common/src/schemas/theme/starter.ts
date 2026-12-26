import { contractVersion, pages } from './registry.js';

/** An id made from a name, that is not among `taken` and is none Orbis uses itself. */
export function starterId(name: string, taken: readonly string[] = []) {
  const plain = name
    .normalize('NFKD')
    .toLowerCase()
    .replace(/\p{M}/gu, '')
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, 50)
    .replace(/^-|-$/g, '');
  const used = new Set<string>([...taken, ...pages, 'default', 'orbis']);
  const wanted = plain || 'my-theme';
  for (let count = 1; ; count++) {
    const id = count === 1 ? wanted : `${wanted}-${count}`;
    if (!used.has(id)) return id;
  }
}

/** A complete small theme that touches each layer once: values, a painted part and a template. */
export const starterTheme = (id: string, name: string): Record<string, string> => ({
  'theme.json': `{
  "api": ${contractVersion},
  "id": ${JSON.stringify(id)},
  "name": ${JSON.stringify(name)},
  "version": "1.0.0",
  "tokens": { "accent": "#1f6f5c", "background": "#dfe9e4", "surface": "#fbfdfc", "ink": "#16211d", "radius": 6 },
  "dark": { "accent": "#7fd1b9", "background": "#0f1614", "surface": "#18211e", "ink": "#e6efeb" },
  "presentation": { "questions": "dialog" }
}
`,
  'theme.css': `:root { --edge: #1f6f5c }
:root[dark] { --edge: #7fd1b9 }
[part="question"] { padding: 0; border-top: 4px solid var(--edge) }
[part="button"][primary] { font-weight: 700 }
.ask { padding: 20px }
.from { color: var(--muted) }
`,
  'templates/question.html': `<div class="ask">
  <if data="question.from"><p class="from">{question.from}</p></if>
  <h2>{question.title}</h2>
  <if data="question.text"><p>{question.text}</p></if>
  <slot name="answers"/>
</div>
`,
});
