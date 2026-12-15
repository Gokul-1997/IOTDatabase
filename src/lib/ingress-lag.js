/*
 * How late readings reach the collector: the moment a reading arrived
 * against its own timestamp (payload.time or payload.timestamp).
 * CNC and standalone energy publishers have independent clocks and queues;
 * an on-time reading from one cannot establish recovery for the other.
 *
 * A few seconds is normal. A gateway that falls behind shows here long
 * before its readings pass the 5-minute limit and are set aside in
 * telemetry_late, so this is the number to alert on
 * (/metrics pms_ingress_lag_max_seconds).
 *
 * In the log, a line naming every late machine and its worst lag when the
 * lateness starts, when another machine falls behind, when it gets worse
 * (past 60 s, 120 s, 240 s — error from 120 s), as a reminder every 15
 * minutes while it lasts, and once for each machine that supplies a new
 * reading under the threshold. Silence does not establish recovery.
 * Not a line per reading (three a second on 6 Oct 2026), and not
 * the same line every minute: the Fanuc gateway ran a steady 15 s behind for
 * days, and a minute-by-minute repeat of that read like a fault.
 */

const FORGET_MS = 10 * 60_000;   // a machine not heard from for 10 min drops off /metrics
export const MAX_STALE_MS = 5 * 60_000;
// steps towards the 5-minute limit; a lag that crosses one is logged at once
const STEPS_MS = [60_000, 120_000, 240_000];

function createSourceLagTracker({ warnMs = 10_000, everyMs = 60_000, remindMs = 15 * 60_000, limitMs = MAX_STALE_MS, log, now = Date.now } = {}, windowStart = now()) {
  const latest = new Map();   // machine id → { ms, at }
  let late = new Map();       // machine id → counts and worst lag since the last summary
  const shown = new Map();    // unresolved reported machines → last reported severity step
  const recovered = new Set(); // reported machines with a subsequent on-time reading
  let lastShownAt = -Infinity;
  const staleStep = STEPS_MS.length + 1;
  const stepOf = ms => ms > limitMs ? staleStep : STEPS_MS.filter(s => ms > s).length;

  function forget(t) {
    for (const [id, v] of latest) {
      if (t - v.at <= FORGET_MS) continue;
      latest.delete(id);
      shown.delete(id);
      recovered.delete(id);
    }
  }

  function summarize(t) {
    forget(t);
    if (late.size) {
      const machines = {};
      const staleByMachine = {};
      let stale = 0;
      let readings = 0;
      let worst = 0;
      let previousStep = 0;
      let newlyLate = false;
      for (const [id, m] of late) {
        machines[id] = m.worstMs;
        if (m.stale) {
          staleByMachine[id] = { readings: m.stale, retained: m.retainedStale };
          stale += m.stale;
        }
        readings += m.readings;
        worst = Math.max(worst, m.worstMs);
        const previous = shown.get(id);
        // Only crossings into the stale bucket need a per-machine alert.
        // Keep lesser severity steps grouped so adjacent arrivals across a
        // window boundary don't produce two identical warnings.
        if (previous == null || (m.stale && previous < staleStep)) newlyLate = true;
        previousStep = Math.max(previousStep, previous ?? 0);
      }
      const step = stepOf(worst);
      if (newlyLate || step > previousStep || t - lastShownAt >= remindMs) {
        log(step >= 2 ? 'error' : 'warn', 'readings arriving late', {
          machines, late_readings: readings, worst_ms: worst,
          stale_readings: stale, stale_by_machine: staleByMachine,
          threshold_ms: warnMs, limit_ms: limitMs, window_s: Math.round((t - windowStart) / 1000)
        });
        for (const [id, m] of late) {
          if (latest.has(id)) shown.set(id, stepOf(m.worstMs));
        }
        lastShownAt = t;
      }
    }
    if (recovered.size) {
      log('info', 'readings on time again', { machines: [...recovered], threshold_ms: warnMs });
      for (const id of recovered) shown.delete(id);
      recovered.clear();
      if (!shown.size) lastShownAt = t;
    }
    late = new Map();
    windowStart = t;
  }

  return {
    observe(machineId, lagMs, retained) {
      const t = now();
      latest.set(machineId, { ms: lagMs, at: t });
      if (shown.has(machineId)) {
        if (lagMs > warnMs) recovered.delete(machineId);
        else recovered.add(machineId);
      }
      if (lagMs > warnMs) {
        const m = late.get(machineId) || { readings: 0, worstMs: 0, stale: 0, retainedStale: 0 };
        m.readings++;
        if (lagMs > limitMs) {
          m.stale++;
          if (retained) m.retainedStale++;
        }
        m.worstMs = Math.max(m.worstMs, Math.round(lagMs));
        late.set(machineId, m);
      }
      if (t - windowStart >= everyMs) summarize(t);
    },

    summarizeDue() {
      const t = now();
      if (t - windowStart >= everyMs) summarize(t);
    },

    /* The latest lag of every machine heard from in the last 10 minutes.
       Negative means the gateway's clock is ahead of this server's. */
    snapshot() {
      const t = now();
      forget(t);
      const machines = {};
      let worst = null;
      for (const [id, v] of latest) {
        machines[id] = Math.round(v.ms);
        if (!worst || v.ms > worst.lag_ms) worst = { machine_id: id, lag_ms: Math.round(v.ms) };
      }
      return { worst, machines };
    }
  };
}

export function createLagTracker(options = {}) {
  const sources = new Map();
  const startedAt = (options.now ?? Date.now)();
  return {
    observe(machineId, lagMs, source = 'cnc', retained = false) {
      if (source !== 'cnc' && source !== 'energy') throw new RangeError('Unknown telemetry source');
      if (!sources.has(source)) {
        sources.set(source, createSourceLagTracker({ ...options,
          log: (level, msg, meta) => options.log?.(level, msg, { ...meta, source })
        }, startedAt));
      }
      sources.get(source).observe(machineId, lagMs, retained);
      // A silent publisher can still have an unsummarized late observation.
      // Other traffic closes its window without establishing its recovery.
      for (const tracker of sources.values()) tracker.summarizeDue();
    },

    /* Preserve aggregate fields for health/metrics consumers. Each machine's
       aggregate is its worst latest source lag; sources retain both clocks. */
    snapshot() {
      const machines = {}, snapshots = {};
      let worst = null;
      for (const [source, tracker] of sources) {
        const snapshot = tracker.snapshot();
        snapshots[source] = snapshot;
        for (const [id, ms] of Object.entries(snapshot.machines)) {
          if (!Object.hasOwn(machines, id) || ms > machines[id]) machines[id] = ms;
        }
        if (snapshot.worst && (!worst || snapshot.worst.lag_ms > worst.lag_ms)) worst = snapshot.worst;
      }
      return { worst, machines, sources: snapshots };
    }
  };
}

/* The /metrics lines, in seconds. */
export function lagMetricLines({ worst, machines, sources = {} }) {
  const sec = ms => (ms / 1000).toFixed(1);
  return [
    ...(worst ? [`pms_ingress_lag_max_seconds ${sec(worst.lag_ms)}`] : []),
    ...Object.entries(machines).map(([id, ms]) => `pms_ingress_lag_seconds{machine_id="${id}"} ${sec(ms)}`),
    ...Object.entries(sources).flatMap(([source, snapshot]) => [
      ...(snapshot.worst ? [`pms_ingress_lag_source_max_seconds{source="${source}"} ${sec(snapshot.worst.lag_ms)}`] : []),
      ...Object.entries(snapshot.machines).map(([id, ms]) =>
        `pms_ingress_lag_source_seconds{source="${source}",machine_id="${id}"} ${sec(ms)}`)
    ])
  ];
}
