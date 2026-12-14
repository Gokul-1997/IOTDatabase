import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createJournal } from '../src/lib/journal.js';
import { createMessageProcessor } from '../src/lib/message-processor.js';
import { shiftAt } from '../src/lib/shifts.js';

const boundary = Date.parse('2026-12-14T10:00:00+05:30') / 1000;
const shifts = [{ id: 1, start: 0, end: 36000 }, { id: 2, start: 36000, end: 86399 }];
const gap = 89_892;

function setup({ allow = '4:22', prior = null, journal } = {}) {
  const records = [];
  const processor = createMessageProcessor({
    partsResetRecoveryMachines: allow, hydrate: async () => prior,
    journal: journal || { append: record => records.push(record), syncThrough: async () => {} },
    redis: { isReady: false }, lookupMachine: async () => ({ id: 22, company_id: 4 }),
    shifts: { shiftFor: (_, time) => shiftAt(shifts, time), shiftsOf: () => shifts }
  });
  const send = (offset, count) => processor.handleMessage('device', {
    time: boundary + offset, machine_status: 'RUN', parts_count: count
  }, (boundary + offset) * 1000);
  return { records, send, state: () => processor.state(22) };
}

function output(records) {
  return records.flatMap(record => record.h || []).reduce((sum, h) => sum + h.produced, 0);
}

test('VMC-6 after a day offline counts only observed advances from 3 to 64', async () => {
  const { records, send, state } = setup({ allow: '9:10, 4:22' });
  await send(-gap, 100);
  await send(0, 3);
  await send(3, 3);
  await send(6, 4);
  await send(9, 4);
  expect(output(records)).toBe(0);
  expect(state()).toMatchObject({ parts_counter_uncertain: true, parts_baseline: 100 });
  for (let count = 5; count <= 64; count++) {
    await send((count - 3) * 6, count);
    await send((count - 3) * 6 + 3, count);
  }
  expect(output(records)).toBe(61);
  expect(records[1].gap.unallocated_parts).toBe(0);
  expect(state()).toMatchObject({ parts_count: 64, parts_baseline: 64, parts_counter_uncertain: false });
  await send(372, 100);
  expect(output(records)).toBe(61);
  await send(375, 101);
  expect(output(records)).toBe(62);
});

test.each(['', '22', '*', '4:*', '5:22,4:23'])('recovery requires explicit tenant and machine opt-in (%s)', async allow => {
  const { send, state, records } = setup({ allow });
  await send(-gap, 100);
  for (const [i, count] of [3, 4, 5, 6].entries()) await send(i, count);
  expect(output(records)).toBe(0);
  expect(state()).toMatchObject({ parts_counter_uncertain: true, parts_baseline: 100 });
});

test.each([
  [gap, [3, 100, 3, 100, 3, 4, 5]],
  [gap, [3, 4, 100, 3, 4, 5]],
  [gap, [3, 4, 3, 4, 5]],
  [gap, [3, 4, 50, 51, 52]],
  [gap, [43, 43, 43, 43]],
  [299, [3, 4, 5, 6]]
])('ambiguous progress after %i seconds keeps the high-water mark for %j', async (delay, counts) => {
  const { send, records, state } = setup();
  await send(-delay, 100);
  for (const [i, count] of counts.entries()) await send(i, count);
  expect(output(records)).toBe(0);
  expect(state()).toMatchObject({ parts_counter_uncertain: true, parts_baseline: 100 });
});

test('a missing count on reconnect cannot itself count as progress', async () => {
  const { send, records } = setup();
  await send(-gap, 100);
  for (const [i, count] of [null, null, 43, 44, 44].entries()) await send(i, count);
  expect(output(records)).toBe(0);
  await send(5, 45);
  expect(output(records)).toBe(2);
});

test('a second reset below the old high still recovers without counting either cached total', async () => {
  const { send, records, state } = setup();
  await send(-gap, 100);
  for (const [i, count] of [70, 71, 72].entries()) await send(i, count);
  for (const [i, count] of [60, 61, 62, 72, 90, 100].entries()) await send(gap + i, count);
  expect(output(records)).toBe(4);
  expect(state()).toMatchObject({ parts_baseline: 100, parts_counter_uncertain: false });
  expect(state().parts_reset_ceiling).toBeUndefined();
});

test('opt-in preserves normal increments, explicit resets and unallocated positive gaps', async () => {
  const { send, records, state } = setup();
  for (const [i, count] of [90, 93, 0, 1, 2, 3].entries()) await send(i, count);
  await send(gap, 100);
  expect(output(records)).toBe(6);
  expect(state()).toMatchObject({ parts_baseline: 100, unallocated_parts: 97, parts_counter_uncertain: false });
});

test.each([0, 61, 300])('same-second readings and another outage of %i seconds cannot confirm progress', async delay => {
  const { send, records } = setup();
  await send(-gap, 100);
  await send(0, 3);
  await send(3, 4);
  await send(3 + delay, 5);
  expect(output(records)).toBe(0);
});

test.each([[60, 2], [0, 0]])('a legacy stuck baseline needs a CNC gap (known seconds %i)', async (known, expected) => {
  const { send, records } = setup({ prior: {
    company_id: 4, machine_id: 22, parts_count: 64, parts_baseline: 100, received_at: boundary,
    parts_counter_uncertain: true, last_gap: { from: boundary - gap, to: boundary - 600, known_state_seconds: known }
  } });
  await send(1, 65);
  await send(2, 66);
  expect(output(records)).toBe(expected);
});

test('durable replay releases a deferred part once into the original shift and hour', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'counter-gap-'));
  let journal;
  function restart(allow) {
    journal?.close();
    journal = createJournal({ dir, fsyncMs: 1 });
    journal.open();
    return setup({ journal, allow }).send;
  }
  try {
    let send = restart('4:22');
    await send(-gap - 10, 100);
    await send(-10, 3);
    await send(-5, 4);
    send = restart('4:22');
    await send(-5, 4);
    await send(5, 5);
    send = restart('');
    await send(5, 5);
    await send(8, 12);
    await send(11, 100);
    const records = journal.read(100).records;
    expect(records.map(record => record.r.parts_count)).toEqual([100, 3, 4, 5, 12, 100]);
    const buckets = records.flatMap(record => record.h).filter(h => h.produced);
    expect(buckets).toHaveLength(2);
    expect(buckets).toContainEqual(expect.objectContaining({ shift_id: 1, hour_start: boundary - 3600,
      produced: 1, run: 0, idle: 0, manual: 0, energy: 0 }));
    expect(buckets).toContainEqual(expect.objectContaining({ shift_id: 2, hour_start: boundary, produced: 1 }));
  } finally { journal?.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
