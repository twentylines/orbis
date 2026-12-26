export function waitForWorkspaceReady(surface: HTMLElement | null, ready: () => void, slow: () => void, timeoutMs = 15000, visualBudgetMs = 1500) {
  const guest = Boolean(surface?.classList?.contains('desktop-guest'));
  if (!surface || (!surface.querySelector('.desktop-view-home') && !guest)) {
    ready();
    return () => undefined;
  }
  const desktop = surface;
  let stopped = false;
  let fontsReady = false;
  let visualsOptional = false;
  let essentialsReady = false;
  const decoded = new WeakMap<HTMLImageElement, string>();
  const decoding = new WeakMap<HTMLImageElement, string>();
  const document = surface.ownerDocument;
  const observer = new MutationObserver(check);
  let errorCheck: number | undefined;
  let visualTimeout: number | undefined;
  const timeout = window.setTimeout(() => {
    if (!essentialsReady) slow();
  }, timeoutMs);
  function stop() {
    stopped = true;
    observer.disconnect();
    window.clearTimeout(timeout);
    window.clearTimeout(visualTimeout);
    document.removeEventListener('load', check, true);
    window.clearTimeout(errorCheck);
    document.removeEventListener('error', afterError, true);
  }
  function afterError() {
    // The logo switches to its fallback in the image error handler.
    window.clearTimeout(errorCheck);
    errorCheck = window.setTimeout(check, 0);
  }
  function check() {
    if (stopped) return;
    // Suspense and route revalidation can replace the entire desktop without
    // changing the parent's ready flag. Never wait on the detached tree.
    const current = desktop.isConnected === false ? document.querySelector('.desktop') : desktop;
    if (!current) {
      essentialsReady = false;
      return;
    }
    // An address that only leads on, like /time-machine, starts as Home and ends on another page.
    if (!guest && !current.querySelector('.desktop-view-home') && current.querySelector('.desktop-view-app')) {
      stop();
      ready();
      return;
    }
    const home = guest ? document.querySelector('.desktop-guest') : current.querySelector('.workspace');
    if (!home && (current.classList.contains('desktop-fallback') || current.querySelector('.desktop-view-home .desktop-section-unavailable'))) {
      stop();
      ready();
      return;
    }
    essentialsReady = home?.getAttribute('data-startup-ready') === 'true' && !home.querySelector('[data-startup-ready="false"]');
    if (!home) return;
    if (essentialsReady) {
      visualTimeout ??= window.setTimeout(() => {
        visualsOptional = true;
        check();
      }, visualBudgetMs);
      if (visualsOptional) {
        stop();
        ready();
        return;
      }
    }
    let pending = false;
    const batch: Promise<void>[] = [];
    for (const image of home.querySelectorAll<HTMLImageElement>('img')) {
      if (image.dataset?.startupOptional === 'true') continue;
      const source = image.currentSrc || image.src;
      if (image.complete && decoded.get(image) === source) continue;
      if (image.loading === 'lazy') {
        const { top, bottom } = image.getBoundingClientRect();
        if (top >= innerHeight || bottom <= 0) continue;
        image.loading = 'eager';
      }
      if (image.complete && !image.naturalWidth) continue;
      if (image.complete && typeof image.decode !== 'function') continue;
      pending = true;
      if (!image.complete || decoding.get(image) === source) continue;
      decoding.set(image, source);
      const complete = () => {
        if (decoding.get(image) !== source) return;
        decoded.set(image, source);
        decoding.delete(image);
      };
      batch.push(image.decode().then(complete, complete));
    }
    if (batch.length) void Promise.all(batch).then(check);
    if (!essentialsReady || pending || !fontsReady) return;
    stop();
    ready();
  }
  observer.observe(document.body, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ['data-startup-ready', 'src'],
  });
  document.addEventListener('load', check, true);
  document.addEventListener('error', afterError, true);
  // Font readiness and image decode are independent. Prepare both together,
  // retaining the final gate so the workspace never reveals between them.
  check();
  const settleFonts = () => {
    fontsReady = true;
    check();
  };
  void (document.fonts?.ready ?? Promise.resolve()).then(settleFonts, settleFonts);
  return stop;
}
