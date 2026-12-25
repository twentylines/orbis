/** Far above what a check takes on an idle machine, far below what a person would notice as hanging. */
export const slowest = 5000;

export const plain = {
  manifest: '{ "api": 1, "id": "plain", "name": "Plain", "version": "1.0.0", "tokens": { "accent": "#245edb" } }',
  css: `:root[dark] { --glow: #123456 }
@font-face { font-family: "Retro"; src: url("assets/retro.woff2") format("woff2"); }
@keyframes rise { from { opacity: 0; transform: translateY(8px) } to { opacity: 1 } }
[part="card"], .box[part="window"][active] { background: url(assets/hills.png) center, linear-gradient(var(--accent), var(--glow)); font-family: Retro, sans-serif }
[part="button"]:not([disabled]):hover::before { content: "» "; animation: rise 0.2s ease-out }
@media (max-width: 700px) and (hover: hover) { [part="dialog"] [part="button"]:nth-child(2n+1) { padding: calc(4px + 1em) } }`,
};

/** One piece, repeated until the file is as large as it may be. */
export const modules: [name: string, piece: string, end?: string][] = [
  ['opening brackets', '('],
  ['opening braces', '{'],
  ['closing braces', '}'],
  ['quotes', '"'],
  ['backslashes', '\\'],
  ['comments', '/**/'],
  ['open comments', '/*'],
  ['open html comments', '<!--'],
  ['open tags', '<div '],
  ['nested tags', '<div>'],
  ['closing tags', '</p>'],
  ['open values', '{a'],
  ['values', '{cpu.percent}'],
  ['entities', '&amp;'],
  ['addresses', 'url('],
  ['long addresses', `url(${'a'.repeat(2000)}`],
  ['numbers', '1 '],
  ['times', '1s '],
  ['commas', ','],
  ['curves', 'steps(1,', ')'],
  ['digits', '9'],
  ['letters', 'a'],
  ['hyphens', '-'],
  ['spaces', ' ', 'x'],
  ['lines', '\n', 'x'],
  ['unknown parts', '[part="windoww"]{color:red}'],
  ['states', '[part="window"][active]'],
  ['rules', '[part="card"]{color:red}'],
  ['selectors', '[part="card"] '],
  ['arrays', '['],
  ['names', '"a":1,'],
  ['nulls', '\0'],
];
