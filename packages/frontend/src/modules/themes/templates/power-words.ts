const kept = 'Your apps keep running.';

/** What Turn off means here. Null is an account that may only log out. */
export const powerWords = (target: 'orbis' | 'server' | null): Record<string, string> =>
  target === null
    ? { 'power.title': 'Log out', 'power.text': kept }
    : target === 'server'
      ? { 'power.target': target, 'power.title': 'Turn off this server', 'power.text': 'Turn off and Restart stop all apps.' }
      : { 'power.target': target, 'power.title': 'Turn off Orbis', 'power.text': kept };
