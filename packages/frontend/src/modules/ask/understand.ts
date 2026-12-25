import { normaliseSearch } from '@runtipi/common/search';

/** What a sentence means to Orbis itself. Nothing here asks an AI, and nothing leaves the browser. */
export type Verb = 'start' | 'stop' | 'restart' | 'update' | 'backup' | 'logs' | 'tab' | 'manage' | 'uninstall';
export type ValueName = 'disk' | 'memory' | 'processor' | 'temperature' | 'address' | 'updates' | 'uptime';
export type AskApp = {
  key: string;
  name: string;
  /** Other words that find it, such as the images of a Docker app. They never beat a name. */
  words?: string;
  kind: 'app' | 'paired' | 'docker' | 'link' | 'server';
  verbs: readonly Verb[];
};
export type AskPlace = { key: string; label: string; words: string; kind: 'page' | 'setting'; exact?: readonly string[] };
export type AskWorld = {
  apps: readonly AskApp[];
  places: readonly AskPlace[];
  values: readonly ValueName[];
  /** The words of Orbis in the language of the person, where they are translated. */
  translated?: Partial<Record<Verb, readonly string[]>>;
};
export type Meaning =
  | { kind: 'app'; app: AskApp; state: boolean }
  | { kind: 'do'; verb: Verb; app: AskApp }
  | { kind: 'update-all' }
  | { kind: 'value'; value: ValueName }
  | { kind: 'place'; place: AskPlace }
  | { kind: 'store'; query: string };
export type Understood = {
  found: Meaning[];
  /** Orbis has no answer of its own, so an AI may go first when one is connected. */
  asks: boolean;
};

const verbs: Record<Verb, readonly string[]> = {
  restart: ['restart', 'reboot', 'reload', 'relaunch'],
  stop: ['stop', 'pause', 'halt', 'kill', 'disable'],
  start: ['start', 'launch', 'resume', 'enable'],
  update: ['update', 'upgrade'],
  backup: ['backup'],
  logs: ['log', 'logs', 'errors'],
  tab: ['tab', 'browser'],
  manage: ['manage', 'configure', 'settings', 'options'],
  uninstall: ['uninstall', 'remove', 'delete'],
};
const phrases: readonly [RegExp, string][] = [
  [/\b(?:turn|switch|power|shut) (?:it )?off\b|\bshut ?down\b/g, ' stop '],
  [/\b(?:turn|switch|power|boot) (?:it )?on\b/g, ' start '],
  [/\b(?:turn|switch|power|shut) (.+?) (?:off|down)\b/g, ' stop $1 '],
  [/\b(?:turn|switch|power) (.+?) on\b/g, ' start $1 '],
  [/\bback(?:ing)?[ -]?up\b/g, ' backup '],
  [/\bwhats new\b/g, ' changelog '],
  [/\b(?:restart|reboot) (?:the |my )?server\b/g, ' powermenu '],
  [/\bget rid of\b/g, ' uninstall '],
  [/\bnew window\b/g, ' tab '],
  [/\bup to date\b/g, ' updates '],
];
const values: Record<ValueName, readonly string[]> = {
  disk: ['disk', 'disks', 'space', 'storage', 'full', 'free', 'drive', 'speicherplatz', 'festplatte'],
  memory: ['memory', 'mem', 'ram', 'arbeitsspeicher'],
  processor: ['processor', 'cpu', 'load', 'busy', 'slow', 'prozessor', 'auslastung'],
  temperature: ['temperature', 'temperatures', 'temp', 'temps', 'hot', 'heat', 'warm', 'temperatur'],
  address: ['ip', 'address', 'adresse'],
  updates: ['updates', 'outdated', 'aktualisierungen'],
  uptime: ['uptime', 'laufzeit'],
};
const say = (words: string) => new Set(words.split(' '));
const filler = say(
  'the my a an is are was how much many do does did i have has had on in at of what whats which when to it its please can could you we server there any for me show open go see view tell find get give now currently right still left right up running online down status healthy use used using with and or s this that be been long here app apps set turn switch change make new take ' +
    'der die das den dem ein eine mein meine ist sind wie viel viele hat habe ich auf im in von was welche bitte zeig zeige offne lauft noch frei wird und mit fur mir andern wechseln server',
);
const state = /\b(?:is|are|was|status|running|up|down|online|healthy|working|lauft|ist)\b/;
const wants = /\b(?:why|explain|compare|versus|vs|should|because|recommend|suggest|better|best|warum|wieso|erklar\w*|vergleich\w*)\b/;
const makes = /\b(?:make|create|build|write|design|help|plan|erstell\w*|bau\w*|schreib\w*)\b/;
const everything = /\b(?:all|everything|every|alle|alles)\b/;
const vague = say('free full');
const install = say('install add download store browse installieren');

function edits(a: string, b: string, limit: number) {
  if (Math.abs(a.length - b.length) > limit) return limit + 1;
  let before: number[] = [];
  let last = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      let cost = Math.min((last[j] ?? 0) + 1, (row[j - 1] ?? 0) + 1, (last[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) cost = Math.min(cost, (before[j - 2] ?? 0) + 1);
      row[j] = cost;
    }
    before = last;
    last = row;
  }
  return last[b.length] ?? limit + 1;
}
const slips = (word: string) => (word.length >= 7 ? 2 : word.length >= 4 ? 1 : 0);
/** How well a typed word fits a known one: exactly, as its beginning, or with a typing mistake. */
function fit(word: string, known: string) {
  if (word === known) return 100;
  if (word.length >= 3 && known.startsWith(word)) return 80;
  const limit = slips(word);
  if (!limit) return 0;
  const away = edits(word, known, limit);
  if (away <= limit) return 60 - away * 10;
  return word.length >= 5 && known.length > word.length && edits(word, known.slice(0, word.length), 1) <= 1 ? 40 : 0;
}

const vocabulary = new Set([...Object.values(verbs), ...Object.values(values)].flat());

type Named = { app: AskApp; score: number; from: number; to: number };
function name(app: AskApp, words: readonly string[]): Named | null {
  const parts = normaliseSearch(app.name).split(' ').filter(Boolean);
  const whole = parts.join('');
  let best: Named | null = null;
  for (let from = 0; from < words.length; from++)
    for (let to = Math.min(words.length, from + 4); to > from; to--) {
      const joined = words.slice(from, to).join('');
      const one = to - from === 1;
      if (one && words.length > 1 && filler.has(joined)) continue;
      let score = 0;
      if (joined === whole) score = 100;
      else if ((joined.length >= 2 || words.length === 1) && whole.startsWith(joined)) score = 80 + Math.min(9, joined.length);
      else if (one && joined.length >= 3 && parts.some((part) => part.startsWith(joined))) score = 72;
      else if (!one || !vocabulary.has(joined)) {
        const spoken = Math.max(fit(joined, whole), one ? Math.max(...parts.map((part) => fit(joined, part)), 0) : 0);
        score = spoken && spoken < 72 ? spoken : 0;
      }
      if (one && score < 100 && vocabulary.has(joined)) score = Math.min(score, 30);
      if (score && (!best || score > best.score)) best = { app, score, from, to };
    }
  if (!best && app.words) {
    const other = normaliseSearch(app.words).split(' ');
    const from = words.findIndex(
      (word) => word.length >= 3 && !filler.has(word) && !vocabulary.has(word) && other.some((one) => one.startsWith(word)),
    );
    if (from >= 0) return { app, score: 20, from, to: from + 1 };
  }
  return best;
}

/** Said without an app, these offer the first apps they fit. Each of them asks before it does something. */
const broad: Verb[] = ['restart', 'stop'];
const kinds: AskApp['kind'][] = ['app', 'paired', 'docker', 'link', 'server'];

export function understand(text: string, world: AskWorld): Understood {
  let plain = ` ${normaliseSearch(text.replace(/['’]/g, '').slice(0, 400))} `;
  for (const [phrase, meaning] of phrases) plain = plain.replace(phrase, meaning);
  const words = plain.trim().split(/\s+/).filter(Boolean).slice(0, 40);
  const wanted = words.join(' ');
  if (!words.length) return { found: [], asks: false };
  const asked = wants.test(wanted);

  const named = world.apps
    .flatMap((app) => name(app, words) ?? [])
    .sort(
      (a, b) => b.score - a.score || kinds.indexOf(a.app.kind) - kinds.indexOf(b.app.kind) || a.from - b.from || a.app.name.localeCompare(b.app.name),
    );
  const top = named[0];
  const shopping = words.some((word) => install.has(word));
  const browsing = shopping && words.every((word) => install.has(word) || filler.has(word));
  const place = placeOf(browsing ? ['store'] : words, world.places);
  // A page called exactly this wins over an app that only starts with it.
  const called = place.exact && (!top || top.score < 100);
  // "Uptime" is a reading, and also how an app begins. More words settle it, one word offers both.
  const doubtful = top?.score === 30;
  const strong =
    top && !called && !(doubtful && words.length > 1)
      ? named.filter(({ score }) => score >= Math.min(top.score, 72) - 12 && score >= top.score - 20)
      : [];
  const spoken = new Set(strong.length && top && !doubtful ? words.slice(top.from, top.to) : []);
  const rest = words.filter((word) => !spoken.has(word));

  const taken = new Set<string>();
  const verbsSaid = asked ? [] : said(rest, taken, world.translated);
  const found: Meaning[] = [];
  const all = everything.test(wanted);
  if (all && verbsSaid.includes('update')) {
    found.push({ kind: 'update-all' });
    for (const word of rest) if (everything.test(word)) taken.add(word);
  }

  const doable = strong.flatMap(({ app }) =>
    verbsSaid.filter((verb) => app.verbs.includes(verb)).map((verb): Meaning => ({ kind: 'do', verb, app })),
  );
  if (strong.length <= 3 || doable.length <= 3) found.push(...doable.slice(0, 4));
  const heard = Object.entries(values).filter(
    ([value, known]) =>
      world.values.includes(value as ValueName) &&
      rest.some((word) => !install.has(word) && !(verbsSaid.length && taken.has(word)) && known.some((one) => fits(word, one)) && taken.add(word)),
  );
  // "Free" is about the disk unless something else was named.
  const measured =
    heard.length > 1 ? heard.filter(([value]) => value !== 'disk' || rest.some((word) => !vague.has(word) && values.disk.includes(word))) : heard;
  const looking = state.test(wanted);
  const only =
    strong.length > 0 &&
    strong.every(({ app }) => app.name === top?.app.name) &&
    rest.every((word) => filler.has(word) || doubtful) &&
    !looking &&
    !asked;
  // What the app can do comes before apps of the same name on other servers.
  const handy = (['start', 'restart', 'logs', 'manage', 'update'] as const).flatMap((verb): Meaning[] =>
    only && top?.app.verbs.includes(verb) ? [{ kind: 'do', verb, app: top.app }] : [],
  );
  const matching = strong.slice(0, 8).map(({ app }): Meaning => ({ kind: 'app', app, state: looking || asked }));
  found.push(...matching.slice(0, 1), ...handy, ...matching.slice(1));

  const free = rest.filter((word) => !filler.has(word) && !taken.has(word));
  const readings = measured.map(([value]): Meaning => ({ kind: 'value', value: value as ValueName }));
  const places = strong.length && (doable.length || top?.score === 100) ? [] : place.found;
  // A reading is the answer. Only the page about it is worth a row beside it.
  const near = measured.length && !place.sure ? places.filter(({ kind }) => kind === 'page').slice(0, 1) : places;
  const shown = near.slice(0, 6).map((one): Meaning => ({ kind: 'place', place: one }));
  // "Memory" is a reading and a page. A setting that carries every word is what was meant.
  if (place.sure && !doable.length && !measured.some(([value]) => place.sure !== value)) found.push(...shown, ...readings);
  else found.push(...readings, ...shown);

  const known = new Set(place.said);
  const unknown = free.filter((word) => !(places.length && known.has(word)) && !install.has(word));
  const query = words.filter((word) => !install.has(word) && !filler.has(word)).join(' ');
  // "Update" and "add an app" name no app, so they lead to what can be updated and to the Store.
  if (!strong.length && !all && !asked && verbsSaid[0] === 'update' && !readings.length && world.values.includes('updates'))
    found.unshift({ kind: 'value', value: 'updates' });
  const bare =
    !strong.length && !found.length && !unknown.length && !words.includes('server') ? verbsSaid.find((verb) => broad.includes(verb)) : undefined;
  if (bare) for (const app of world.apps.filter((one) => one.verbs.includes(bare)).slice(0, 5)) found.push({ kind: 'do', verb: bare, app });
  const orders = verbsSaid.length > 0 || all;
  if (!strong.length && !asked && !orders && query.length > 2 && unknown.length && (shopping || !found.length))
    found.push({ kind: 'store', query: spelled(text) || query });

  const asks =
    asked || (makes.test(wanted) && unknown.filter((word) => !makes.test(word)).length > 0) || unknown.length > 1 || (looking && !found.length);
  return { found, asks };
}

const spelled = (text: string) =>
  text
    .split(/\s+/)
    .filter((word) => !install.has(normaliseSearch(word)) && !filler.has(normaliseSearch(word)))
    .join(' ');
const fits = (word: string, known: string) => fit(word, known) >= (word.length > 4 ? 40 : 80) && (word.length > 3 || word === known);

/** The things to do that were said, with exact words before typing mistakes. */
function said(words: readonly string[], taken: Set<string>, translated: AskWorld['translated'] = {}) {
  const found = new Map<Verb, number>();
  for (const word of words) {
    if (install.has(word)) continue;
    let best: { verb: Verb; score: number } | undefined;
    for (const verb of Object.keys(verbs) as Verb[])
      for (const known of [...verbs[verb], ...(translated[verb] ?? []).map(normaliseSearch)]) {
        const score = known.includes(' ') ? (words.join(' ').includes(known) && known.split(' ').includes(word) ? 100 : 0) : fit(word, known);
        if (score >= (word.length > 3 ? 40 : 100) && score > (best?.score ?? 0)) best = { verb, score };
      }
    if (!best || filler.has(word) || (best.score < 100 && vocabulary.has(word))) continue;
    taken.add(word);
    found.set(best.verb, Math.max(best.score, found.get(best.verb) ?? 0));
  }
  return [...found].sort((a, b) => b[1] - a[1]).map(([verb]) => verb);
}

function placeOf(words: readonly string[], all: readonly AskPlace[]) {
  const without = (list: readonly string[], drop: (word: string) => boolean) => {
    const left = list.filter((word) => !drop(word));
    return left.length ? left : list;
  };
  const useful = words.length === 1 ? words : words.filter((word) => !filler.has(word));
  const orders = new Set(Object.values(verbs).flat());
  const looked = without(useful, (word) => install.has(word) || (orders.has(word) && word !== 'backup'));
  const wanted = [words, useful, looked].map((list) => list.join(' '));
  const only = looked.length === 1 ? (looked[0] ?? '') : '';
  const heard = (word: string, known: string, close: boolean) => {
    const score = fit(word, known);
    return score === 100 || score === 80 || (close && !orders.has(word)) ? score : 0;
  };
  const scored = all
    .map((place, order) => {
      const label = normaliseSearch(place.label);
      const names = [label, ...(place.exact ?? []).map(normaliseSearch)];
      const exact = wanted.some((one) => names.includes(one)) || (only.length > 0 && names.includes(only));
      const title = label.split(' ');
      const more = normaliseSearch(place.words).split(' ');
      const hits = looked.map((word) => {
        if (only && only.length < 3) return 0;
        const own = Math.max(...title.map((one) => heard(word, one, true)));
        return own || Math.max(...more.map((one) => heard(word, one, word.length > 5)), 0) * 0.7;
      });
      const carried = looked.filter((_, index) => (hits[index] ?? 0) > 0);
      const begins = only.length > 0 && only.length < 3 && names.some((one) => one.startsWith(only));
      const complete = looked.length > 0 && carried.length === looked.length;
      const near = looked.join('') === title.join('');
      const sum = hits.reduce((total, one) => total + one, 0) / Math.max(1, looked.length);
      const score = exact
        ? 1000
        : near
          ? 900
          : begins
            ? place.kind === 'page'
              ? 250
              : 240
            : sum * (complete ? 3 : carried.length / Math.max(1, looked.length));
      return { place, label, order, score, carried, complete: complete || begins || exact, exact };
    })
    .filter(({ complete, carried, score }) => complete || (carried.length > 0 && score >= 24))
    .sort((a, b) => b.score - a.score || a.order - b.order);
  const top = scored[0];
  const labels = new Set<string>();
  const found = scored.filter(({ complete, label }) => complete === top?.complete && !labels.has(label) && labels.add(label));
  return {
    found: found.map(({ place }) => place),
    said: new Set(found.slice(0, 6).flatMap(({ carried }) => carried)),
    exact: top?.exact === true,
    sure: top?.complete && top.score >= 200 && looked.length > 1 ? top.place.key : undefined,
  };
}
