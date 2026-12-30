import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useCoast, useServerRestore } from '@/components/recovery-progress/restore-flight';
import { holdRestoreFlight } from '@/components/recovery-progress/restore-hold';
import { Spring } from '@/desktop/spring';
import { useOwnTheme } from '@/modules/themes/active-look';
import type { BackupCredentials } from '../system-backups/backup-api';
import { accountProblem, type AccountProblem } from '../system-backups/backup-account-fields';
import type { HistoryCheck } from '../history/history-api';
import {
  backRequest,
  canClose,
  clampStop,
  firstTarget,
  HISTORY_BUSY,
  laneStops,
  putBack,
  startPutBack,
  type PutBack,
  type PutBackEvent,
  type Stop,
  type Target,
} from './lane-model';
import { coasts, followed, journeyOf, runningTarget } from './journey';
import type { LaneSource } from './lane-source';
import { markRestoreSeen } from './restore-notice';

export type LaneView = 'lane' | 'inside' | 'files';

/** Travel along the lane. Position 0 is now, 1 the newest moment, and so on. */
export const travelSpring = () => new Spring(0, 300, 2 * 0.8 * Math.sqrt(300));

type Stopping = { busy: boolean; proof: boolean; problem: string | null };
const notStopping: Stopping = { busy: false, proof: false, problem: null };
const BUSY_TRIES = 8;
const notAdded = 'The new moment could not be added.';
const message = (error: unknown) => (error instanceof Error && error.message ? error.message : 'This did not work. Try again.');

/**
 * The model every look of Memory Lane draws: the moments, where you are, what is open and the put-back flow.
 * A theme replaces the scene and keeps all of this.
 */
export function useMemoryLane(source: LaneSource, options: { app?: string | null; moment?: string | null; onLeave: () => void }) {
  const [scope, setScope] = useState<string | null>(options.app ?? null);
  const moments = source.history?.moments;
  const stops = useMemo(() => laneStops(moments ?? [], scope), [moments, scope]);
  const [index, setIndex] = useState(0);
  /** Where the lane travels to once it is open: the asked moment, or the newest of the asked app. */
  const [start] = useState(() => {
    const at = options.moment ? stops.findIndex((stop) => stop.kind === 'moment' && stop.moment.id === options.moment) : -1;
    return at > 0 ? at : options.app && stops.length > 1 ? 1 : 0;
  });
  const travel = useRef(travelSpring()).current;
  const [view, setView] = useState<LaneView>('lane');
  const [filesApp, setFilesApp] = useState<string | null>(null);
  // A put back that already runs is followed at once.
  const [sheet, setSheet] = useState<PutBack | null>(() => {
    const target = source.operator ? runningTarget(source.history) : null;
    return target ? { step: 'started', target, check: null } : null;
  });
  const sheetRef = useRef<PutBack | null>(sheet);
  const [addFirst, setAddFirst] = useState(true);
  const [account, setAccount] = useState<AccountProblem | null>(null);
  const [runId, setRunId] = useState<string | null>(null);
  const [contents, setContents] = useState<{ moment: string; check?: HistoryCheck; reason?: string } | null>(null);
  const stopsRef = useRef(stops);
  stopsRef.current = stops;
  const count = stops.length;
  const current: Stop = stops[clampStop(index, count)] ?? { kind: 'now' };

  const apply = useCallback((event: PutBackEvent) => {
    const before = sheetRef.current;
    if (!before) return null;
    const next = putBack(before, event);
    sheetRef.current = next;
    setSheet(next);
    return next;
  }, []);

  const goTo = useCallback(
    (target: number, stiffness = 300) => {
      const to = clampStop(target, stopsRef.current.length);
      travel.target = to;
      travel.stiffness = stiffness;
      travel.damping = 2 * 0.8 * Math.sqrt(stiffness);
      return to;
    },
    [travel],
  );

  // Moments can arrive or be forgotten while the lane is open. The one in front stays in front.
  const frontId = current.kind === 'moment' ? current.moment.id : null;
  const seen = useRef({ stops, id: frontId });
  useLayoutEffect(() => {
    const was = seen.current;
    if (was.stops !== stops && was.id !== null) {
      seen.current = { stops, id: was.id };
      const at = stops.findIndex((stop) => stop.kind === 'moment' && stop.moment.id === was.id);
      const to = at < 0 ? clampStop(index, stops.length) : at;
      if (to !== index) {
        setIndex(to);
        travel.snap(to);
        return;
      }
    }
    seen.current = { stops, id: frontId };
  }, [stops, index, frontId, travel]);

  const rescope = useCallback(
    (app: string | null) => {
      const id = seen.current.id;
      const next = laneStops(moments ?? [], app);
      const at = id ? next.findIndex((stop) => stop.kind === 'moment' && stop.moment.id === id) : -1;
      const to = at >= 0 ? at : app && next.length > 1 ? 1 : 0;
      setScope(app);
      setIndex(to);
      travel.snap(to);
      setView('lane');
    },
    [moments, travel],
  );

  // ---------- what is open ----------
  const openInside = useCallback(() => {
    if (current.kind !== 'moment') return;
    setView('inside');
    const { moment, shape } = current;
    if (contents?.moment === moment.id) return;
    setContents({ moment: moment.id });
    // Sizes and what is not included only come with a check. A moment that is not whole is only checked per app.
    const target = scope
      ? { moment: moment.id, app: scope }
      : shape.whole
        ? { moment: moment.id }
        : shape.single
          ? { moment: moment.id, app: shape.apps[0] }
          : null;
    if (!target) return;
    source.check(target).then(
      (check) => setContents((was) => (was?.moment === moment.id ? { moment: moment.id, check } : was)),
      (error: unknown) => setContents((was) => (was?.moment === moment.id ? { moment: moment.id, reason: message(error) } : was)),
    );
  }, [current, contents, scope, source]);
  /** Files go back to where they were opened from: the contents of the moment, or the lane. */
  const filesFrom = useRef<LaneView>('lane');
  const openFiles = useCallback(
    (app?: string | null) => {
      if (current.kind !== 'moment') return;
      setFilesApp(app ?? scope ?? current.shape.apps[0] ?? null);
      setView((was) => {
        if (was !== 'files') filesFrom.current = was;
        return 'files';
      });
    },
    [current, scope],
  );
  const back = useCallback(() => setView((was) => (was === 'files' ? filesFrom.current : 'lane')), []);

  // ---------- put back ----------
  const openPutBack = useCallback(
    (target?: Target | null) => {
      if (!source.operator) return;
      const first = target ?? firstTarget(current, scope, Boolean(source.server));
      if (!first) return;
      const state = startPutBack(first);
      sheetRef.current = state;
      setSheet(state);
      setAddFirst(true);
      setAccount(null);
    },
    [current, scope, source.operator, source.server],
  );
  const runCheck = useCallback(async () => {
    const state = apply({ type: 'check' });
    if (state?.step !== 'checking') return;
    const { moment, app, path } = state.target;
    try {
      const check = await source.check({ moment, ...(app ? { app } : {}), ...(path ? { path } : {}) });
      apply({ type: 'checked', check, now: Date.now() });
    } catch (error) {
      apply({ type: 'check-failed', reason: message(error) });
    }
  }, [apply, source]);
  const acceptUnsafe = useCallback((on: boolean) => apply({ type: 'accept-unsafe', on }), [apply]);
  const choose = useCallback(
    (target: Target) => {
      apply({ type: 'choose', target });
      void runCheck();
    },
    [apply, runCheck],
  );

  const credentialsRef = useRef<BackupCredentials | undefined>(undefined);
  /** Kept while the put back runs, so that it can be stopped without typing the password again. */
  const restoreProof = useRef<BackupCredentials | undefined>(undefined);
  const [stopping, setStopping] = useState<Stopping>(notStopping);
  const goBack = useCallback(async () => {
    const state = sheetRef.current;
    if (state?.step !== 'going') return;
    const request = { ...backRequest(state), ...(credentialsRef.current ? { credentials: credentialsRef.current } : {}) };
    try {
      for (let attempt = 1; ; attempt += 1) {
        try {
          await source.goBack(request);
          break;
        } catch (error) {
          if (attempt >= BUSY_TRIES || message(error) !== HISTORY_BUSY || sheetRef.current?.step !== 'going') throw error;
          await new Promise((resolve) => window.setTimeout(resolve, 1500));
        }
      }
      apply({ type: 'started' });
    } catch (error) {
      setAccount(accountProblem(error));
      apply({ type: 'refused', reason: message(error) });
    } finally {
      credentialsRef.current = undefined;
    }
  }, [apply, source]);

  const confirm = useCallback(
    async (credentials?: BackupCredentials) => {
      credentialsRef.current = credentials;
      restoreProof.current = credentials;
      setStopping(notStopping);
      setAccount(null);
      const state = apply({ type: 'confirm', now: Date.now(), addFirst, operator: source.operator });
      if (state?.step === 'going') return goBack();
      if (state?.step !== 'adding') return;
      try {
        const { run: added } = await source.addMoment();
        if (sheetRef.current?.step !== 'adding') {
          if (added?.status === 'running') await source.cancel(added.id).catch(() => undefined);
          return;
        }
        if (added?.status === 'running') setRunId(added.id);
        else if (added?.status !== 'succeeded') throw new Error(added?.message || notAdded);
        else if (apply({ type: 'added', now: Date.now() })?.step === 'going') await goBack();
      } catch (error) {
        apply({ type: 'refused', reason: message(error) });
      }
    },
    [apply, addFirst, goBack, source],
  );

  // The moment that is added first ends on its own; then the server goes back.
  const run = source.history?.run;
  useEffect(() => {
    if (!runId || !run || run.id !== runId || run.status === 'running') return;
    setRunId(null);
    if (run.status === 'succeeded') {
      const after = apply({ type: 'added', now: Date.now() });
      if (after?.step === 'going') void goBack();
    } else if (sheetRef.current?.step === 'adding') apply({ type: 'refused', reason: run.message || notAdded });
  }, [run, runId, apply, goBack]);

  const stopAdding = useCallback(async () => {
    apply({ type: 'stop-adding' });
    setRunId(null);
    if (runId) await source.cancel(runId).catch(() => undefined);
  }, [apply, runId, source]);

  const ready = sheet?.step === 'ready';
  useEffect(() => {
    if (!ready) return;
    const timer = window.setInterval(() => apply({ type: 'tick', now: Date.now() }), 1000);
    return () => window.clearInterval(timer);
  }, [ready, apply]);

  const closeSheet = useCallback(() => {
    const state = sheetRef.current;
    if (state && !canClose(state)) return false;
    if (state?.step === 'adding') void stopAdding();
    restoreProof.current = undefined;
    setStopping(notStopping);
    sheetRef.current = null;
    setSheet(null);
    return true;
  }, [stopAdding]);

  const restore = source.history?.restore ?? null;
  const known =
    sheet?.step === 'started' &&
    restore &&
    restore.moment === sheet.target.moment &&
    (restore.app ?? null) === sheet.target.app &&
    restore.path === sheet.target.path
      ? restore
      : null;
  // Orbis itself is replaced here, so the lane stays until it is back. A theme shows its own screens meanwhile.
  const themed = Boolean(useOwnTheme());
  const server = !themed && sheet?.target.app === null && (sheet.step === 'going' || sheet.step === 'started');
  useLayoutEffect(() => (server ? holdRestoreFlight() : undefined), [server]);
  const serverId = useRef<string | null>(null);
  serverId.current = server ? (known?.id ?? serverId.current) : null;
  const news = useServerRestore(serverId.current);
  const away = news?.away === true;
  const ownRestore = useMemo(() => (server ? followed(known, news) : known), [server, known, news]);
  const flown = useMemo(() => journeyOf(sheet, stops, ownRestore), [sheet, stops, ownRestore]);
  const progress = useCoast(flown?.progress ?? 0, server && coasts(ownRestore, away));
  const journey = useMemo(() => (flown && progress > flown.progress ? { ...flown, progress } : flown), [flown, progress]);
  const finished = ownRestore && ownRestore.status !== 'running' ? ownRestore.id : null;
  useEffect(() => {
    if (!finished) return;
    markRestoreSeen(finished);
    restoreProof.current = undefined;
  }, [finished]);

  const stoppable = ownRestore?.status === 'running' && ownRestore.canCancel ? ownRestore.id : null;
  const cancelRestore = useCallback(
    async (typed?: BackupCredentials) => {
      if (!stoppable) return;
      const credentials = typed?.password ? typed : restoreProof.current;
      if ((source.proof.stop ?? source.proof.restore) && !credentials?.password) {
        setStopping({ busy: false, proof: true, problem: null });
        setAccount({ field: 'password', message: 'Type your account password to stop.' });
        return;
      }
      setAccount(null);
      setStopping((was) => ({ ...was, busy: true, problem: null }));
      try {
        await source.cancelRestore(stoppable, credentials);
        setStopping((was) => ({ ...was, busy: false }));
      } catch (error) {
        const field = accountProblem(error);
        if (field) restoreProof.current = undefined;
        setAccount(field);
        setStopping((was) => ({ busy: false, proof: was.proof || field !== null, problem: field ? null : message(error) }));
      }
    },
    [stoppable, source],
  );

  return {
    source,
    stops,
    count,
    index,
    current,
    /** Set by the scene while it travels: the stop nearest to the front. */
    setIndex,
    travel,
    goTo,
    start,
    scope,
    rescope,
    view,
    openInside,
    openFiles,
    filesApp,
    setFilesApp,
    back,
    contents: current.kind === 'moment' && contents?.moment === current.moment.id ? contents : null,
    sheet,
    openPutBack,
    choose,
    runCheck,
    confirm,
    addFirst,
    setAddFirst,
    acceptUnsafe,
    /** A wrong password or code, for its field. */
    account,
    setAccount,
    stopAdding,
    closeSheet,
    restore: ownRestore,
    /** The put back as a flight, once it was confirmed. A look without one shows the sheet instead. */
    journey,
    /** The whole server is being replaced: whether it is silent, and whether nothing is known of it any more. */
    server: server ? { away, over: news?.over === true } : null,
    cancelRestore,
    /** Stopping a put back: busy, whether it needs the password typed again, and why it did not stop. */
    stopping,
    leave: options.onLeave,
  };
}

export type MemoryLaneController = ReturnType<typeof useMemoryLane>;
