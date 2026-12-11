import { createMessageProcessor } from '../src/lib/message-processor.js';
import { observeFirstCycle, shiftInstance } from '../src/lib/first-part-cycle.js';

const part = { part_name: 'Valve body', part_number: '00452-A', operation_number: 'OP20' };
const base = Math.floor(Date.parse('2026-12-11T02:30:00Z') / 1000);
const read = (offset, fields = {}) => ({
  part, shiftId: 1, shiftStart: base, program: 40, time: base + offset,
  count: 7, delta: 0, reliable: true, running: true, ...fields
});

test('journals one completed cycle without changing the production counts or configured cycle', async () => {
  const records = [];
  const processor = createMessageProcessor({
    journal: { append: record => records.push(record), syncThrough: async () => {} },
    shifts: { shiftFor: () => 1, shiftsOf: () => [{ id: 1, start: 28_800, end: 57_600 }] },
    lookupMachine: async () => ({ id: 7, company_id: 4, plant_id: 2 }),
    hydrate: async () => null
  });
  const send = (offset, fields) => processor.handleMessage('fixture', {
    time: base + offset, machine_status: 'RUN', program_number: 40, parts_count: 7, ...fields
  }, (base + offset) * 1000);

  await send(0, { component: part, machine_status: 'IDLE', downtime: 4 });
  for (let i = 10; i < 610; i += 10) await send(i);
  await send(610, { parts_count: 8 });
  const samples = records.at(-1).component.details.observed_cycle_samples;
  expect(samples).toEqual([{
    observed_cycle_reason_code: '4', observed_cycle_reason_at: base,
    observed_cycle_started_at: base + 10, observed_cycle_completed_at: base + 610,
    observed_cycle_shift_id: 1, observed_cycle_time_seconds: 600
  }]);
  expect(records.at(-1).component.details.cycle_time_seconds).toBeNull();
  expect(records.flatMap(record => record.h).reduce((sum, hour) => sum + hour.produced, 0)).toBe(1);
  await send(620, { parts_count: 8, job_name: 'Controller comment' });
  expect(records.at(-1).component).toBeUndefined();
});

test.each([
  [80, {}], [20, { count: 9, delta: 2 }], [20, { count: 0 }], [20, { reliable: false }],
  [20, { alarming: true }], [20, { shiftStart: base + 86_400 }],
  [20, { program: 41 }], [20, { part: { ...part, operation_number: 'OP30' } }]
])('uncertain or changed observation at +%s seconds produces no cycle', (offset, change) => {
  let state = observeFirstCycle(null, read(0, { running: false, reason: 4 }));
  state = observeFirstCycle(state, read(10));
  state = observeFirstCycle(state, read(offset, { count: 8, delta: 1, ...change }));
  expect(state.samples).toEqual([]);
});

test('a different downtime reason does not replace the first sample', () => {
  const readings = [
    read(0, { running: false, reason: 4 }), read(10), read(20, { count: 8, delta: 1 }),
    read(30, { running: false, reason: 5, count: 8 }), read(40, { count: 8 }), read(50, { count: 9, delta: 1 }),
    read(60, { running: false, reason: 4, count: 9 }), read(70, { count: 9 }), read(90, { count: 10, delta: 1 })
  ];
  const state = readings.reduce(observeFirstCycle, null);
  expect(state.samples.map(s => [s.observed_cycle_reason_code, s.observed_cycle_time_seconds])).toEqual([['4', 10], ['5', 10]]);
});

test('overnight shift observations after midnight belong to the previous start day', () => {
  const start = Date.parse('2026-12-10T14:30:00Z') / 1000;
  const shifts = [{ id: 3, start: 72_000, end: 28_800 }];
  expect(shiftInstance(shifts, 3, start + 6 * 3600)).toBe(start);
});
