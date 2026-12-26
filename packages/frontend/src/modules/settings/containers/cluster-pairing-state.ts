function requestGate() {
  let generation = 0;
  return {
    begin: () => ++generation,
    invalidate: () => {
      generation++;
    },
    current: (token: number) => token === generation,
  };
}

type PairingAuthority = { sessionIdentity: object; userId: number; username: string; operator: boolean; hostId?: string; role?: string };
export function authorityRequestGate() {
  const gate = requestGate();
  let previous: PairingAuthority | undefined;
  return {
    ...gate,
    bind: (next: PairingAuthority) => {
      const keys = ['sessionIdentity', 'userId', 'username', 'operator', 'hostId', 'role'] as const;
      if (!previous || keys.some((key) => !Object.is(previous?.[key], next[key]))) gate.invalidate();
      previous = { ...next };
    },
  };
}

export function requestScope(gate: ReturnType<typeof requestGate>) {
  const token = gate.begin();
  const current = () => gate.current(token);
  const commit = (update: () => void) => {
    if (current()) update();
  };
  return {
    current,
    commit,
    accept: async <T>(response: Promise<T>, update: (value: T) => void) => {
      const value = await response;
      commit(() => update(value));
    },
  };
}
export type PairingRequestScope = ReturnType<typeof requestScope>;
