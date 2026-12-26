export type RouteManifest = {
  routes: Record<string, { module: string; imports?: string[]; css?: string[] } | undefined>;
};

export function parseRouteManifest(source: string): RouteManifest {
  const json = source.replace(/^window\.__reactRouterManifest=/, '').replace(/;\s*$/, '');
  const parsed = JSON.parse(json) as Partial<RouteManifest> | null;
  if (!parsed || typeof parsed !== 'object' || !parsed.routes || typeof parsed.routes !== 'object') {
    throw new Error('Invalid route manifest.');
  }
  return parsed as RouteManifest;
}

export function collectPreloadAssets(manifest: RouteManifest, html: string) {
  const listed = new Set(html.match(/\/assets\/[\w.-]+\.(?:js|css)/g) ?? []);
  const files = (ids: string[]) => {
    const all = ids.flatMap((id) => {
      const route = manifest.routes[id];
      if (!route?.module) throw new Error(`Missing route ${id} in route manifest.`);
      return [route.module, ...(route.imports ?? []), ...(route.css ?? [])];
    });
    return [...new Set(all.map((file) => file.replace(/#$/, '')))].filter((file) => !listed.has(file));
  };
  const shell = files(['components/routes/authenticated-route']);
  if (!shell.length) throw new Error('No shell assets found to preload.');
  const apps = files(['modules/app/pages/installed-apps-layout', 'my-apps']).filter((file) => !shell.includes(file));
  if (!apps.length) throw new Error('No apps route assets found to preload.');
  return { shell, apps };
}

export function buildPreloadScript(shell: string[], apps: string[]) {
  return [
    '(()=>{',
    'const add=(f,k)=>{const l=document.createElement("link");if(k==="f"){l.rel="preload";l.as="fetch";l.crossOrigin="anonymous";}else{const c=f.endsWith(".css");l.rel=c?"preload":"modulepreload";if(c)l.as="style";}l.href=f;document.head.append(l);};',
    'const cookie=(n)=>{try{const m=document.cookie.match(new RegExp("(?:^|;\\\\s*)"+n+"=([^;]*)"));return m?decodeURIComponent(m[1]):"";}catch{return "";}};',
    'const store=(s,k)=>{try{return s.getItem(k)||"";}catch{return "";}};',
    'const nav=()=>{try{if(Array.isArray(navigator.languages))for(const l of navigator.languages)if(l)return l;return navigator.language||"";}catch{return "";}};',
    'const raw=new URLSearchParams(location.search).get("lng")||cookie("i18next")||store(localStorage,"i18nextLng")||store(sessionStorage,"i18nextLng")||nav()||document.documentElement.getAttribute("lang")||"";',
    'let lng=raw;if(lng.includes("-")){try{lng=Intl.getCanonicalLocales(lng)[0]||lng;}catch{}}',
    'if(/^[A-Za-z0-9_-]{2,16}$/.test(lng)&&lng!=="cimode"){add(`/api/i18n/locales/translation/${lng}.json`,"f");if(lng!=="en")add("/api/i18n/locales/translation/en.json","f");}',
    'const p=location.pathname;',
    'if(/^\\/(?:login|register|reset-password|recovery)(?:\\/|$)/.test(p))return;',
    `${JSON.stringify(shell)}.forEach((f)=>add(f));`,
    `if(/^\\/apps\\/?$/.test(p))${JSON.stringify(apps)}.forEach((f)=>add(f));`,
    '})()',
  ].join('');
}

export function injectPreloadHead(html: string, script: string) {
  if (!html.includes('</head>')) throw new Error('Missing </head> in index.html.');
  return html.replace('</head>', `<script data-orbis-preload>${script}</script></head>`);
}
