import { istSecondOfDay } from './shifts.js';

const DAY_SECONDS = 86_400;
const MAX_GAP_SECONDS = 60;
const MAX_REASON_SAMPLES = 64;

export function shiftInstance(shifts, shiftId, time) {
  const shift = shifts.find(row => row.id === shiftId);
  if (!shift) return null;
  const second = istSecondOfDay(time);
  const start = time - second + shift.start;
  return second < shift.start ? start - DAY_SECONDS : start;
}

/** Capture the first uninterrupted single-part cycle for each reported reason.
 * The API verifies the reason against a recorded Setting downtime event. */
export function observeFirstCycle(previous, reading) {
  const { part, shiftId, shiftStart, time, count, delta, running, alarming, reason, reliable } = reading;
  if (!part?.part_number || shiftId == null || shiftStart == null) return null;

  const identity = JSON.stringify([part.part_number.trim().toLowerCase(), part.operation_number?.trim().toLowerCase() ?? null]);
  const program = reading.program ?? previous?.program ?? null;
  const sameJob = previous?.identity === identity && previous.shiftId === shiftId &&
    previous.shiftStart === shiftStart && previous.program === program;
  const samples = sameJob ? previous.samples : [];
  const gap = sameJob ? time - previous.time : Infinity;
  const state = { identity, program, shiftId, shiftStart, time, count, samples, phase: null };

  if (!reliable || alarming || count == null) return state;
  const validReason = Number.isSafeInteger(reason) && reason > 0;
  if (!running) {
    if (validReason && delta === 0) {
      state.phase = { reason: String(reason), reasonAt: time, start: null };
    }
    return state;
  }

  const phase = sameJob ? previous.phase : null;
  if (!phase || gap <= 0 || gap > MAX_GAP_SECONDS || previous.count == null) return state;
  const change = count - previous.count;
  if (change < 0 || change > 1 || delta !== change) return state;
  if (phase.start == null && change !== 0) return state;
  if (change === 0) {
    state.phase = { ...phase, start: phase.start ?? time };
    return state;
  }
  if (samples.length >= MAX_REASON_SAMPLES || samples.some(sample => sample.observed_cycle_reason_code === phase.reason)) return state;

  state.samples = [...samples, {
    observed_cycle_reason_code: phase.reason,
    observed_cycle_reason_at: phase.reasonAt,
    observed_cycle_started_at: phase.start,
    observed_cycle_completed_at: time,
    observed_cycle_shift_id: shiftId,
    observed_cycle_time_seconds: time - phase.start
  }];
  return state;
}
