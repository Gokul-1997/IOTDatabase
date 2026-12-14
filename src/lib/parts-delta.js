/*
 * Pure parts-count delta logic for MQTT telemetry.
 * Extracted so it can be unit-tested without a broker / DB / Redis.
 *
 * Real-world quirks this handles:
 *   - Counter reset on power cycle (parts_count goes from N → 0)
 *   - Stale-counter recovery (machine reboots showing old value, e.g. parts=28)
 *     until it actually starts producing → must NOT count those as new parts
 *   - Connection drop → counter went up while we weren't looking → trust delta
 *   - Reconnect spike — machine reconnects with accumulated absolute counter
 *     while Redis held a lower previous value (e.g. prev=7, curr=150 → delta=143)
 *   - Long server downtime — prev comes from DB fallback after Redis expiry;
 *     delta can legitimately exceed MAX_PARTS_DELTA in this case
 */

// No machine can physically produce more than this many parts between two 2-second
// telemetry messages. Tune lower if your fastest cycle time is longer than ~6 seconds.
const MAX_PARTS_DELTA = 20;

// When the gap between messages is this long, the delta could legitimately be large
// (server was down, machine kept producing). Use a much higher ceiling.
const GAP_RECOVERY_THRESHOLD_SEC = 300;  // 5 min — same as Redis TTL
const MAX_PARTS_DELTA_GAP        = 5000; // effectively unlimited for gap recovery

export function partsCountOf(value) {
  if (!['number', 'string'].includes(typeof value) || !String(value).trim()) return null;
  const number = Number(value);
  // telemetry_raw.parts_count is PostgreSQL INT4. Live state and the durable
  // row must reject the same values instead of publishing an unstorable count.
  return Number.isSafeInteger(number) && number >= 0 && number <= 2147483647 ? number : null;
}

/**
 * @param {number} prevCount   - last known parts_count (from Redis or DB fallback)
 * @param {number} currCount   - current parts_count from MQTT payload
 * @param {number} [gapSeconds] - seconds since prevCount was recorded (0 = same session)
 */
export function partsDelta(prevCount, currCount, gapSeconds = 0) {
  if (prevCount == null) return 0;          // first message of a session
  const prev = partsCountOf(prevCount);
  const curr = partsCountOf(currCount);
  if (prev === null || curr === null) return 0;

  const isGapRecovery = gapSeconds >= GAP_RECOVERY_THRESHOLD_SEC;
  const maxDelta      = isGapRecovery ? MAX_PARTS_DELTA_GAP : MAX_PARTS_DELTA;

  let delta = curr - prev;

  if (delta < 0) {
    // Counter went backwards: reset.
    // Trust the new value only if it's small (indicates a real reset to 0..2).
    return curr <= 2 ? curr : 0;
  }

  if (delta >= 5 && prev <= 2 && !isGapRecovery) {
    // Stale-counter recovery — machine just reported a high number after sitting
    // at near-zero. Treat as carryover, not real production.
    // Skip this check for gap recovery — the machine genuinely produced those parts.
    return 0;
  }

  if (delta > maxDelta) {
    // Reconnect spike in normal operation — counter jumped by more than physically
    // possible between two consecutive messages. Drop it.
    // In gap recovery mode, maxDelta is very high so only true spikes are dropped.
    return 0;
  }

  return delta;
}

/** Keep a counter high-water mark across unexplained backward readings.
 * A 11 → 5 → 11 oscillation is not six new parts on every rebound. Only a
 * confirmed reset near zero may lower the baseline. Raw readings remain
 * unchanged for diagnosis; an ambiguous reset can undercount, never invent
 * its missing output. The caller journals this baseline with the reading.
 */
export function partsCounterStep(previous, current, gapSeconds = 0) {
  const baseline = partsCountOf(previous);
  const count = partsCountOf(current);
  if (count === null) return { delta: 0, baseline, regressed: false };
  if (baseline === null) return { delta: 0, baseline: count, regressed: false };
  if (count < baseline && count > 2) return { delta: 0, baseline, regressed: true };
  return { delta: partsDelta(baseline, count, gapSeconds), baseline: count, regressed: false };
}

/**
 * Optional recovery for controllers that can restart above 2 while offline.
 * A rising replay is indistinguishable from a new counter, so enable this
 * only for reviewed machines. Never count the value carried into reconnect.
 * The first +1 is journaled with its original production bucket and is
 * released only if a second +1 confirms progress below the old high.
 */
export function observePartsCounter(previous, current, gapSeconds, recover = false) {
  const baseline = partsCountOf(previous?.parts_baseline) ?? partsCountOf(previous?.parts_count);
  const count = partsCountOf(current);
  const step = partsCounterStep(baseline, count, gapSeconds);
  let candidate = previous?.parts_reset;

  // Keep this guard even if recovery is subsequently disabled. A jump to
  // a cached total must not book the difference from the lowered baseline.
  const ceiling = previous?.parts_reset_ceiling;
  if (ceiling != null && (count === null || count > 2)) {
    if (step.delta > 1) step.delta = 0;
    if (count === null || count < ceiling) step.ceiling = ceiling;
  }

  if (!recover || baseline === null) return step;
  if (gapSeconds >= GAP_RECOVERY_THRESHOLD_SEC) {
    // Some controllers resume status messages before the counter is available.
    return count === null || step.regressed ? { ...step, reset: { count } } : step;
  }
  if (gapSeconds > 60) return step;

  // Upgrade an already stuck journal once, only with evidence of a CNC
  // outage. Start at its latest reading, never backfill the missing period.
  // A null marker means this collector already rejected a candidate.
  const gap = previous.last_gap;
  const prior = partsCountOf(previous.parts_count);
  if (candidate === undefined && previous.parts_counter_uncertain &&
      gap?.known_state_seconds === 60 && gap.to - gap.from >= GAP_RECOVERY_THRESHOLD_SEC &&
      prior > 2 && prior < baseline) {
    candidate = { count: prior };
  }
  if (!candidate) return step;
  if (count === null) return candidate.count === null ? { ...step, reset: candidate } : step;
  if (!step.regressed) return step;
  if (candidate.count === null) return { ...step, reset: { count } };
  if (count === candidate.count) return { ...step, reset: candidate };
  if (gapSeconds === 0 || count !== candidate.count + 1) return step;
  if (!candidate.pending) return { ...step, defer: true, reset: { count, pending: {} } };
  return { delta: 1, baseline: count, regressed: false, recovered: true,
    release: candidate.pending, ceiling: ceiling ?? baseline };
}
