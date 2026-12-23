const logoutStorageKey = 'orbis-session-exit';

export const sessionExitBootstrap = `(()=>{
  try {
    const saved=Number(sessionStorage.getItem(${JSON.stringify(logoutStorageKey)}));
    const elapsed=Date.now()-saved;
    if(saved>0&&elapsed>=0&&elapsed<15000)document.documentElement.dataset.orbisSessionState='logging-out';
  } catch {}
})();`;

export function rememberLogout(active: boolean) {
  if (typeof document !== 'undefined') {
    if (active) document.documentElement.dataset.orbisSessionState = 'logging-out';
    else delete document.documentElement.dataset.orbisSessionState;
  }
  try {
    if (active) sessionStorage.setItem(logoutStorageKey, String(Date.now()));
    else sessionStorage.removeItem(logoutStorageKey);
  } catch {
    return;
  }
}

export function isLoggingOff() {
  try {
    const saved = Number(sessionStorage.getItem(logoutStorageKey));
    const elapsed = Date.now() - saved;
    return saved > 0 && elapsed >= 0 && elapsed < 15000;
  } catch {
    return false;
  }
}
