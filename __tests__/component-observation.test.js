import { createMessageProcessor } from '../src/lib/message-processor.js';
import { componentObservation } from '../src/lib/component-observation.js';

const component = { part_name: 'Valve body', part_number: '00452-A', operation_number: 'OP20',
  cycle_time_seconds: 45, target: 160, multiplication_factor: 2 };

test('program names and numbers do not identify a component', () => {
  expect(componentObservation({ job_name: ' RANA ', program_number: 27 })).toBeUndefined();
  expect(componentObservation({ job_name: ' RANA ', program_number: 27 }, component)).toBe(component);
  expect(componentObservation({ program_number: 27 })).toBeUndefined();
  expect(componentObservation({ component: { part_name: 'Invalid\u0000', part_number: 'N/A' } })).toBeUndefined();
});

test('component changes are journaled alongside telemetry only when values change', async () => {
  const records = [];
  const processor = createMessageProcessor({
    journal: { append(record) { return records.push(record); }, syncThrough: async () => {} },
    lookupMachine: async () => ({ id: 7, company_id: 4, plant_id: 5 }),
    hydrate: async () => null,
    shifts: { shiftFor: () => null, shiftsOf: () => [] }
  });
  const second = Math.floor(Date.now() / 1000) - 10;
  const send = (offset, fields) => processor.handleMessage('fixture', {
    time: second + offset, connection: true, machine_status: 'RUN', parts_count: 3, ...fields
  }, (second + offset) * 1000);
  await send(0, { component });
  await send(1, { component });
  await send(2, { component: { part_number: '00452-A', target: '160' } });
  await send(3, { component: null });
  expect(records.map(record => record.component?.details)).toEqual([
    { ...component, identity_observed_at: second }, undefined, undefined, null
  ]);
  expect(records[0].component).toMatchObject({ company_id: 4, plant_id: 5, machine_id: 7 });
  expect(records.every(record => record.r)).toBe(true);
});
