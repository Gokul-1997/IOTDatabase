import { hourlySlices, istHourStart } from './hourly.js';
import { observePartsCounter, partsCountOf } from './parts-delta.js';
import { energyStep } from './energy-step.js';
import { isEnergyPacket, observationTime } from './energy-packet.js';
import { powerSignals, meterReading } from './power-signals.js';
import { conditionSignals, isAlarming, isDisconnected, controllerIdentity, focasResult, activeAlarms } from './condition-signals.js';
import { alarmKey, alarmTransition } from './alarm-transition.js';
import { alarmFields } from './alarm-text.js';
import { fingerprint, validDeviceTime } from './admission.js';
import { MAX_STALE_MS } from './ingress-lag.js';
import { fanucBatterySignals, fanucBatteryAlarms } from './fanuc-battery.js';
import { controllerDowntimeValue } from './controller-downtime.js';
import { componentObservation } from './component-observation.js';
import { observeFirstCycle, shiftInstance } from './first-part-cycle.js';
import { createIdentityQueue } from './controller-identity.js';

const RUN_STATES = new Set(['RUN', 'RUNNING', 'CUTTING']);
const num = v => {
  if (v == null || v === '') return null;
  const n = typeof v === 'number' ? v : parseFloat(String(v).replace(',', '.'));
  return Number.isFinite(n) ? n : null;
};
const int = v => { const n = num(v); return n == null ? null : Math.trunc(n); };
function normalizeMachineState(status, payload) {
  return { machine_status: RUN_STATES.has(String(status || '').toUpperCase()) ? 'RUNNING' : 'IDLE', alarm: isAlarming(payload) };
}

/** Accepted state changes follow durable journal admission, independent of Redis availability. */
export function createMessageProcessor({ journal, shifts, lookupMachine, hydrate, redis,
  recordControllerIdentity = async () => {}, recordMessage = () => {}, count = () => {},
  partsResetRecoveryMachines = process.env.PARTS_RESET_RECOVERY_MACHINES || '',
  log = () => {}, ingressLag, maxStaleMs = MAX_STALE_MS, maxDedup = 10_000, commandTimeoutMs = 250 }) {
  // Comma-separated company_id:machine_id pairs. No global or wildcard opt-in.
  const recoverCounters = new Set(partsResetRecoveryMachines.split(',').map(pair => pair.trim()));
  const states = journal.latestStates?.() || new Map();
  const accepted = new Map();
  const identities = createIdentityQueue({ write: recordControllerIdentity, count, log });
  let lastCncAt, lastEnergyAt, lastPublishedAt;
  let stopping = false;
  function seen(machineId, hash) {
    const at = accepted.get(`${machineId}:${hash}`);
    return at != null && Date.now() - at < 300_000;
  }
  function remember(machineId, hash) {
    accepted.set(`${machineId}:${hash}`, Date.now());
    while (accepted.size > maxDedup) accepted.delete(accepted.keys().next().value);
  }
  async function baseline(machine) {
    if (states.has(machine.id)) {
      const state = states.get(machine.id);
      if (!state || state.company_id == null || state.company_id === machine.company_id) return state;
    }
    const previous = await hydrate(machine);
    states.set(machine.id, previous || null);
    return previous || null;
  }
  async function admit(record) {
    const seq = journal.append(record);
    if (!seq) { count('journal_refused'); throw new Error('Journal refused reading'); }
    await journal.syncThrough(seq);
  }
  async function keepLate(machine, payload, deviceTime, receivedAt, reason) {
    // Controller ordering protects live CNC state, but valid historical meter
    // fields still belong in the electrical timeline. The DB reconciler can
    // replay their affected intervals without inventing runtime or freshness.
    const reading = meterReading(payload);
    await admit({ l: { machine_id: machine.id, company_id: machine.company_id,
      device_time: deviceTime, received_at: receivedAt, reason, payload },
      ...(reading ? { m: { machineId: machine.id, companyId: machine.company_id,
        at: deviceTime, reading, standalone: isEnergyPacket(payload) } } : {}) });
    count(`late_${reason}`);
    if (reading) count('energy_late_accepted');
  }
  // The journal owns admission and alarms. Redis is a replaceable live view.
  // A slow Redis connection gets one in-flight command and one pending
  // snapshot per machine. New snapshots can replace intermediate updates.
  const pendingLive = new Map();
  const maxPendingLive = 1024;
  let publishingLive = false;
  let recoveringLive = false;
  const timedOut = Symbol('redis timeout');

  // A timeout alone leaves EXEC queued and possibly running. Tear down the
  // old connection before issuing another transaction, and let node-redis
  // apply its reconnect backoff. Never replay an EXEC of uncertain outcome.
  async function recoverLive() {
    count('redis_live_timeout');
    if (stopping || !redis.isReady || redis.isOpen === false) return;
    recoveringLive = true;
    try {
      redis.destroy();
      await redis.connect();
    } catch (error) {
      log('warn', 'Redis live reconnect failed', { error: error.message });
    } finally {
      recoveringLive = false;
    }
  }

  async function drainLive() {
    publishingLive = true;
    try {
      while (pendingLive.size && !stopping) {
        const [liveKey, { lastKey, payload, acceptedAt }] = pendingLive.entries().next().value;
        pendingLive.delete(liveKey);
        if (!redis.isReady) {
          count('redis_degraded', 1 + pendingLive.size);
          pendingLive.clear();
          return;
        }
        // Skip snapshots delayed past the collector's freshness window.
        if (Date.now() - acceptedAt >= maxStaleMs) { count('redis_degraded'); continue; }
        let timer;
        const deadline = new Promise(resolve => { timer = setTimeout(resolve, commandTimeoutMs, timedOut); });
        timer.unref?.();
        try {
          const transaction = redis.multi().setEx(lastKey, 300, String(payload.received_at))
            .setEx(liveKey, 300, JSON.stringify(payload))
            .publish('machine_updates', JSON.stringify({ ...payload, ingested_at: Math.floor(acceptedAt / 1000) }))
            .exec();
          if (await Promise.race([transaction, deadline]) === timedOut) {
            count('redis_degraded');
            await recoverLive();
          } else {
            lastPublishedAt = Date.now();
          }
        } catch {
          count('redis_degraded');
        } finally {
          clearTimeout(timer);
        }
      }
    } finally {
      publishingLive = false;
    }
  }

  function publishLive(payload, lastKey, liveKey) {
    if (stopping || (!recoveringLive && !redis?.isReady)) { count('redis_degraded'); return; }
    if (!pendingLive.has(liveKey) && pendingLive.size >= maxPendingLive) {
      pendingLive.delete(pendingLive.keys().next().value);
      count('redis_degraded');
    }
    pendingLive.set(liveKey, { lastKey, payload, acceptedAt: Date.now() });
    if (!publishingLive) void drainLive();
  }

// Persist a standalone meter observation without touching the CNC clock,
// status, counters, battery/alarm transitions or Redis machine liveness.
async function handleEnergy(machine, payload, deviceTime, receivedAt, hash) {
  const prev = await baseline(machine);
  const lastAt = Math.max(Number(prev?.energy_observed_at) || 0, Number(prev?.energy_meter_at) || 0);
  if (deviceTime < lastAt) {
    await keepLate(machine, payload, deviceTime, receivedAt, 'out_of_order');
    remember(machine.id, hash); return;
  }
  if (deviceTime === Number(prev?.energy_observed_at) && prev?.energy_fingerprint === hash) {
    count('duplicate'); return;
  }
  const reading = meterReading(payload);
  const energyLast = prev?.energy_meter != null
    ? { meter: prev.energy_meter, at: prev.energy_meter_at } : null;
  const { delta, last } = energyStep(energyLast, reading.kwh_total, deviceTime);
  const from = energyLast && Number.isFinite(Number(energyLast.at)) ? Number(energyLast.at) : deviceTime;
  const span = Math.max(0, deviceTime - from);
  // Long change-only intervals prove a total change, not which shift used it.
  // Retain that provenance instead of inventing a per-hour distribution.
  const gap = delta > 0 && span > 60 ? {
    company_id: machine.company_id, machine_id: machine.id, from, to: deviceTime,
    known_state_seconds: 0, unallocated_parts: 0, unallocated_energy: delta,
    // Shared DB constraint also covers meter-only gaps; the zero known-state
    // seconds preserve that this observation did not establish CNC runtime.
    reason: 'observations_missing', received_at: receivedAt
  } : null;
  let slices = [];
  if (delta > 0 && !gap) {
    if (span === 0) {
      const shift = shifts.shiftFor(machine.company_id, deviceTime);
      if (shift) slices.push({ company_id: machine.company_id, machine_id: machine.id,
        shift_id: shift, hour_start: istHourStart(deviceTime),
        run: 0, idle: 0, manual: 0, produced: 0, energy: delta });
    } else {
      slices = hourlySlices({ companyId: machine.company_id, machineId: machine.id,
        from, to: deviceTime, energy: delta, shifts: shifts.shiftsOf(machine.company_id) })
        .map(slice => ({ ...slice, run: 0, idle: 0, manual: 0, produced: 0 }));
    }
  }
  const values = { ...(prev?.meter_values || {}) };
  const observed = { ...(prev?.meter_observed_at || {}) };
  for (const [key, value] of Object.entries(reading)) if (value !== null) {
    values[key] = value; observed[key] = deviceTime;
  }
  const state = { ...prev, machine_id: machine.id, company_id: machine.company_id,
    plant_id: machine.plant_id, energy_meter: last?.meter ?? null,
    energy_meter_at: last?.at ?? null, energy_observed_at: deviceTime,
    energy_fingerprint: hash, energy_standalone_at: reading.kwh_total !== null ? deviceTime : prev?.energy_standalone_at, meter_values: values, meter_observed_at: observed,
    unallocated_energy: (prev?.unallocated_energy || 0) + (gap?.unallocated_energy || 0),
    last_gap: gap || prev?.last_gap || null };
  await admit({ m: { machineId: machine.id, companyId: machine.company_id,
    at: deviceTime, reading, standalone: true }, h: slices, state, ...(gap ? { gap } : {}) });
  states.set(machine.id, state); remember(machine.id, hash); count('accepted');
  lastEnergyAt = Date.now();
  count('energy_accepted');
  recordMessage(`${machine.company_id}-${machine.id}-${machine.machine_serial_no}`, payload);
}

async function handleMessage(apiKey, payload, receivedAtMs, retained = false) {
  const machine = await lookupMachine(apiKey);
  if (!machine) { count('unknown_machine'); return; }   // negative-cached; not logged per message

  const deviceTime = observationTime(payload, receivedAtMs);
  if (!validDeviceTime(deviceTime, receivedAtMs)) { count('invalid'); return; }

  const hash = fingerprint(Object.hasOwn(payload, 'time') ? payload : { ...payload, time: deviceTime });
  if (seen(machine.id, hash)) { count('duplicate'); return; }

  /* The collector could not reach the controller, and says so. Its other
     values are whatever it last held, so storing them would record a dead
     network link as an idle machine. Counted, then dropped, so the machine
     goes OFFLINE through the freshness window. */
  if (isDisconnected(payload)) {
    const last = states.get(machine.id);
    if (last?.company_id === machine.company_id && last.plant_id === machine.plant_id &&
        last.first_part_cycle?.phase && deviceTime >= last.first_part_cycle.time) {
      const state = { ...last, first_part_cycle: { ...last.first_part_cycle, phase: null } };
      await admit({ state });
      states.set(machine.id, state);
    }
    count('disconnected');
    return;
  }

  const receivedAt = new Date(receivedAtMs).toISOString();
  const ingressLatencyMs = receivedAtMs - deviceTime * 1000;
  const energyPacket = isEnergyPacket(payload);
  ingressLag?.observe(machine.id, ingressLatencyMs, energyPacket ? 'energy' : 'cnc', retained);

  if (ingressLatencyMs > maxStaleMs) {
    await keepLate(machine, payload, deviceTime, receivedAt, 'stale', ingressLatencyMs);
    remember(machine.id, hash);
    return;
  }

  if (energyPacket) {
    await handleEnergy(machine, payload, deviceTime, receivedAt, hash); return;
  }

  const normalized = normalizeMachineState(payload.machine_status, payload);
  const mode       = payload.mode == null ? null : String(payload.mode).slice(0, 64);
  // the energy meter: PowerData block or the contract's flat keys
  const meter      = powerSignals(payload);
  const energy     = meter.energy;

  const lastKey = `machine:${machine.id}:last_time`;
  const liveKey = `machine:${machine.id}:live`;
  const prev = await baseline(machine);
  if (prev && deviceTime < Number(prev.received_at)) {
    await keepLate(machine, payload, deviceTime, receivedAt, 'out_of_order', ingressLatencyMs);
    remember(machine.id, hash);
    return;
  }
  if (prev && deviceTime === Number(prev.received_at) && prev.fingerprint === hash) {
    count('duplicate'); return;
  }
  // null outside every shift: the reading is still stored and shown live;
  // only production_hourly, which is per shift, has nothing to add
  const shiftId = shifts.shiftFor(machine.company_id, deviceTime);

  const partsCount = partsCountOf(payload.parts_count);

  // The baseline survives Redis loss; a restart recovers it from journal or stored telemetry.
  let prevPartsCount  = prev?.parts_count ?? null;
  let prevReceivedAt  = prev?.received_at ?? null; // device epoch seconds
  let gapSeconds      = 0;

  // Compute gap so partsDelta can relax MAX_PARTS_DELTA for long-downtime recovery
  if (prevReceivedAt) {
    gapSeconds = Math.max(0, deviceTime - prevReceivedAt);
  }

  const counterBaseline = partsCountOf(prev?.parts_baseline) ?? prevPartsCount;
  const recoverCounter = recoverCounters.has(`${machine.company_id}:${machine.id}`);
  const counter = observePartsCounter(prev, partsCount, gapSeconds, recoverCounter);
  const producedDelta = counter.delta;
  const counterRecovered = counter.recovered || (partsCount != null &&
    (counterBaseline == null || partsCount <= 2 || partsCount > Number(counterBaseline)));
  const counterUncertain = counter.regressed || (!!prev?.parts_counter_uncertain && !counterRecovered);
  if (counter.regressed) {
    count('parts_counter_regression');
    if (!prev?.parts_counter_uncertain) log('warn', 'parts counter moved backward; holding production baseline', {
      machine_id: machine.id, baseline: Number(counterBaseline), reported: partsCount
    });
  }

  /* Compared with the last real meter reading, kept in the live state, so a
     dropped read (0) or a misread cannot book the whole meter total as one
     step — see src/lib/energy-step.js. */
  const energyLast = prev?.energy_meter != null
    ? { meter: prev.energy_meter, at: prev.energy_meter_at }
    : null;
  const standaloneWins = deviceTime === Number(prev?.energy_standalone_at);
  const orderedEnergy = (!energyLast || deviceTime >= Number(energyLast.at)) && !standaloneWins ? energy : null;
  const { delta: energyDelta, last: energyNow } = energyStep(energyLast, orderedEnergy, deviceTime);

  /* Every alarm active now — a machine can carry several — computed once and
     kept in the live state, so the next message can tell which codes are new
     and which cleared. Transitions travel in the durable journal and commit alongside telemetry. */
  const battery = fanucBatterySignals(payload, machine.controller_type);
  const batteryAlarms = fanucBatteryAlarms(battery, prev?.battery_alarm_codes || prev?.alarm_codes || []);
  const alarmsNow = [...(normalized.alarm ? activeAlarms(payload, { alarming: true }) : []), ...batteryAlarms.alarms];
  const alarmCodes = alarmsNow.map(alarmKey);

  /* The time since the machine's previous accepted reading, credited to the state it
     was in then — written with the telemetry row, in the same transaction. */
  const longGap = gapSeconds > 60;
  const meterFrom = energyLast && Number.isFinite(Number(energyLast.at)) && Number(energyLast.at) > 0
    ? Number(energyLast.at) : deviceTime;
  const meterGapSeconds = Math.max(0, deviceTime - meterFrom);
  // A cumulative change is real, but a long missing-meter interval cannot
  // establish which hour/shift used it, even when other telemetry continued.
  const longMeterGap = energyDelta > 0 && meterGapSeconds > 60;
  const unallocatedEnergy = longGap || longMeterGap;
  const slices = (prev && prev.received_at)
    ? hourlySlices({
        companyId:  machine.company_id,
        machineId:  machine.id,
        prevStatus: prev.machine_status,
        prevMode:   prev.mode,
        from:       Number(prev.received_at),
        to:         longGap ? Number(prev.received_at) + 60 : deviceTime,
        produced:   longGap ? 0 : counter.defer ? 1 : producedDelta,
        energy:     !unallocatedEnergy && meterFrom === Number(prev.received_at) ? energyDelta : null,
        shifts:     shifts.shiftsOf(machine.company_id)
      })
    : [];
  // Capture the tentative part's exact hour/shift using the normal slicing
  // rules. Only the quantity is deferred. Time and energy are recorded now.
  if (counter.defer) {
    const bucket = slices.find(slice => slice.produced === 1);
    if (bucket) {
      counter.reset.pending = { hour_start: bucket.hour_start, shift_id: bucket.shift_id };
      bucket.produced = 0;
    }
  }
  if (counter.release?.shift_id) {
    slices.push({ company_id: machine.company_id, machine_id: machine.id,
      shift_id: counter.release.shift_id, hour_start: counter.release.hour_start,
      run: 0, idle: 0, manual: 0, produced: 1, energy: 0 });
  }
  // The device timestamp has one-second resolution. A distinct reading can
  // advance the counter in that same second: keep the quantity exactly once
  // without inventing elapsed runtime or a second of energy use.
  if (prev && gapSeconds === 0 && producedDelta > 0 && shiftId) {
    slices.push({ company_id: machine.company_id, machine_id: machine.id, shift_id: shiftId,
      hour_start: istHourStart(deviceTime), run: 0, idle: 0, manual: 0,
      produced: producedDelta, energy: 0 });
  }
  // A zero/missing meter value keeps its earlier real baseline. Split its
  // later delta over that actual meter interval, not just the last telemetry
  // interval, without crediting any runtime or production a second time.
  if (energyDelta > 0 && !unallocatedEnergy &&
      (meterFrom !== Number(prev?.received_at) || meterGapSeconds === 0)) {
    if (meterGapSeconds === 0) {
      if (shiftId) slices.push({ company_id: machine.company_id, machine_id: machine.id, shift_id: shiftId,
        hour_start: istHourStart(deviceTime), run: 0, idle: 0, manual: 0, produced: 0, energy: energyDelta });
    } else {
      slices.push(...hourlySlices({ companyId: machine.company_id, machineId: machine.id,
        from: meterFrom, to: deviceTime, energy: energyDelta,
        shifts: shifts.shiftsOf(machine.company_id) })
        .map(slice => ({ ...slice, run: 0, idle: 0, manual: 0, produced: 0 })));
    }
  }
  const gap = longGap || longMeterGap ? {
    company_id: machine.company_id, machine_id: machine.id,
    from: longGap ? Math.min(Number(prev.received_at), energyDelta > 0 ? meterFrom : Number(prev.received_at)) : meterFrom,
    to: deviceTime,
    known_state_seconds: longGap ? 60 : 0,
    unallocated_parts: longGap ? producedDelta : 0, unallocated_energy: energyDelta,
    reason: 'observations_missing'
  } : null;
  // Counter deltas across an offline gap cannot be assigned to a particular
  // hour/shift. Preserve provenance and raw counters for later reconciliation.

  const controllerDowntime = controllerDowntimeValue(payload);
  const previousPart = prev?.plant_id === machine.plant_id ? prev?.reported_component : undefined;
  let part = componentObservation(payload, previousPart);
  if (part?.part_number && !part.identity_observed_at && part !== previousPart) {
    part = { ...part, identity_observed_at: deviceTime };
  }
  const program = int(payload.program_number ?? payload.program_no ?? payload.o_number);
  const firstCycle = observeFirstCycle(
    prev?.company_id === machine.company_id && prev?.plant_id === machine.plant_id ? prev.first_part_cycle : null,
    {
      part, program, time: deviceTime, shiftId, shiftStart: part?.identity_observed_at
        ? shiftInstance(shifts.shiftsOf(machine.company_id), shiftId, deviceTime) : null,
      running: normalized.machine_status === 'RUNNING', alarming: normalized.alarm,
      reason: controllerDowntime, count: partsCount, delta: producedDelta,
      reliable: !counterUncertain && !prev?.parts_counter_uncertain && ingressLatencyMs <= 60_000
    }
  );
  if (part) {
    const { observed_cycle_samples: priorSamples, ...details } = part;
    const samples = firstCycle?.samples;
    part = samples?.length ? { ...details, observed_cycle_samples: samples } : priorSamples ? details : part;
  }
  const partChanged = part !== undefined && JSON.stringify(part) !== JSON.stringify(previousPart);
  const livePayload = {
      machine_id:     machine.id,
      plant_id:       machine.plant_id,
      company_id:     machine.company_id,
      shift_id:       shiftId,
      machine_status: normalized.machine_status,
      alarm:          normalized.alarm,
      controller_downtime_value: controllerDowntime,
      controller_downtime_observed_at: controllerDowntime === null ? null : deviceTime,
      alarm_codes:    alarmCodes,
      alarm_severities: Object.fromEntries(alarmsNow.map(alarm => [alarmKey(alarm), alarmFields(alarm).severity])),
      battery_alarm_codes: batteryAlarms.codes,
      // Only this packet's diagnostics are fresh. Retained unresolved alarm
      // keys above must never turn old battery readings into current readings.
      ...battery,
      mode,
      spindle_load:   payload.spindle_load ?? 0,
      feed_rate:      payload.feed_rate    ?? 0,
      parts_count:    partsCount ?? prevPartsCount,
      parts_baseline: counter.baseline,
      parts_counter_uncertain: counterUncertain,
      cutting_speed:  payload.cutting_speed ?? 0,
      energy,
      energy_meter:    energyNow?.meter ?? null,
      energy_meter_at: energyNow?.at ?? null,
      received_at:    deviceTime,
      fingerprint:    hash,
      energy_observed_at: Math.max(Number(prev?.energy_observed_at) || 0, meter.energy != null ? deviceTime : 0) || null,
      energy_fingerprint: prev?.energy_fingerprint,
      energy_standalone_at: prev?.energy_standalone_at,
      meter_values: prev?.meter_values,
      meter_observed_at: prev?.meter_observed_at,
      unallocated_parts: (prev?.unallocated_parts || 0) + (gap?.unallocated_parts || 0),
      unallocated_energy: (prev?.unallocated_energy || 0) + (gap?.unallocated_energy || 0),
      last_gap: gap || prev?.last_gap || null
    };

  /*
   * Everything telemetry_raw can hold.
   *
   * Four of these — program_number, total_run_time, total_cutting_time and
   * run_time — are columns that already existed and were already in the
   * INSERT, but were never passed here, so the buffer wrote NULL for them on
   * every one of the ~450,000 rows a day.
   *
   * Names are accepted in more than one spelling where controllers differ.
   * A field the devices do not send yet costs nothing: it arrives as null
   * today and lands the moment the firmware starts including it.
   */
  const row = {
    plant_id:       machine.plant_id,
    company_id:     machine.company_id,
    machine_id:     machine.id,
    machine_status: normalized.machine_status,
    alarm:          normalized.alarm,
    controller_downtime_value: controllerDowntime,
    parts_count:    partsCount,
    spindle_load:   num(payload.spindle_load),
    feed_rate:      num(payload.feed_rate),
    cutting_speed:  num(payload.cutting_speed ?? payload.surface_speed),
    mode,
    energy,
    status:         payload.status ?? null,
    device_time:    deviceTime,
    received_at:    receivedAt,

    // running program on the controller — lets the app warn before a
    // transfer overwrites the program an operator is mid-way through
    program_number: program,

    // controller lifetime counters, in seconds
    total_run_time:     int(payload.total_run_time     ?? payload.powered_on_time),
    total_cutting_time: int(payload.total_cutting_time ?? payload.cutting_time),
    run_time:           int(payload.run_time),

    // electrical, for the energy dashboard
    voltage: meter.voltage,
    current: meter.current,
    power:   meter.power,

    /* Machine condition — Screen 2's gauges. Each axis is independently
       nullable, because on some controllers only one servo reports a
       temperature and a missing sensor must not read as 0 °C. */
    ...conditionSignals(payload),
    ...battery
  };
  if (battery.acc_battery_status) {
    const flat = Object.fromEntries(Object.entries(battery.acc_battery_status)
      .filter(([, state]) => state.low !== null).map(([axis, state]) => [axis, state.low]));
    if (Object.keys(flat).length) row.apc_battery_status = flat;
  }

  const alarm = alarmTransition({ prev: prev ? { ...prev,
    alarm: prev.alarm || (prev.battery_alarm_codes || []).length > 0 } : prev,
    alarms: alarmsNow, isAlarm: alarmsNow.length > 0,
    preserveUnknownBattery: true, batteryClears: batteryAlarms.cleared,
    companyId: machine.company_id, machineId: machine.id, shiftId, deviceTime, receivedAt });
  const reading = meterReading(payload);
  const meterDue = reading !== null;
  livePayload.meter_recorded_at = meterDue ? deviceTime : (prev?.meter_recorded_at ?? null);
  const keepReset = counter.reset || (recoverCounter && counterUncertain);
  const checkpointState = part !== undefined || keepReset || counter.ceiling != null
    ? { ...livePayload } : livePayload;
  if (part !== undefined) checkpointState.reported_component = part;
  if (keepReset) checkpointState.parts_reset = counter.reset ?? null;
  if (counter.ceiling != null) checkpointState.parts_reset_ceiling = counter.ceiling;
  if (firstCycle) checkpointState.first_part_cycle = firstCycle;
  await admit({ r: row, h: slices, state: checkpointState,
    ...(partChanged ? { component: { company_id: machine.company_id, machine_id: machine.id,
      plant_id: machine.plant_id, device_time: deviceTime, received_at: receivedAt, details: part } } : {}),
    ...(gap ? { gap } : {}),
    ...(alarm ? { a: alarm } : {}),
    ...(meterDue ? { m: { machineId: machine.id, companyId: machine.company_id, at: deviceTime, reading } } : {}) });
  states.set(machine.id, checkpointState);
  if (counter.recovered) {
    count('parts_counter_recovered');
    log('info', 'resumed production after counter reset', {
      machine_id: machine.id, company_id: machine.company_id, previous_baseline: counterBaseline, reported: partsCount
    });
  }
  remember(machine.id, hash);
  count('accepted');
  lastCncAt = Date.now();
  if (gap) count('unallocated_parts', producedDelta);
  recordMessage(`${machine.company_id}-${machine.id}-${machine.machine_serial_no}`, payload);
  publishLive(livePayload, lastKey, liveKey);

  // Only after durable admission. A slow machines UPDATE must never hold up
  // this MQTT acknowledgement or readings from other controllers.
  const identity = controllerIdentity(payload);
  const focas    = focasResult(payload);
  if (!stopping && (identity || focas)) identities.enqueue(machine.id, machine.company_id, identity, focas);
}

  async function stopSideEffects(timeoutMs) {
    stopping = true;
    pendingLive.clear();
    if (!identities.size() || timeoutMs <= 0) return;
    let timer;
    const deadline = new Promise(resolve => { timer = setTimeout(resolve, timeoutMs); });
    try { await Promise.race([identities.whenIdle(), deadline]); }
    finally { clearTimeout(timer); }
  }

  const age = at => at == null ? null : Math.max(0, Date.now() - at);
  return { handleMessage, stopSideEffects,
    stats: () => ({
      machines: states.size, dedup_entries: accepted.size,
      identity_pending: identities.size(),
      live_pending: pendingLive.size + Number(publishingLive && !recoveringLive),
      live_reconnecting: recoveringLive,
      last_publish_ms_ago: age(lastPublishedAt),
      last_cnc_accepted_ms_ago: age(lastCncAt),
      last_energy_accepted_ms_ago: age(lastEnergyAt)
    }),
    state: machineId => states.get(machineId) };
}
