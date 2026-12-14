import { jest } from '@jest/globals';
import { installAdmission } from '../src/lib/admission.js';
import { createMessageProcessor } from '../src/lib/message-processor.js';

const tick = () => new Promise(resolve => setImmediate(resolve));
const packet = parts_count => ({ time: Math.floor(Date.now() / 1000), parts_count, machine_status: 'RUN' });
function fixture(options) {
  const records = [];
  const count = jest.fn();
  const processor = createMessageProcessor({
    journal: { append: record => records.push(record), syncThrough: async () => {} },
    shifts: { shiftFor: () => 1, shiftsOf: () => [{ id: 1, start: 0, end: 86399 }] },
    lookupMachine: async key => ({ id: Number(key), company_id: 4 }),
    hydrate: async () => null, count, ...options
  });
  return { processor, records, count };
}

test('QoS 1 ack follows successful disk sync and does not wait for controller SQL', async () => {
  let sync, finish;
  const recordControllerIdentity = jest.fn(() => new Promise(resolve => { finish = resolve; }));
  const { processor } = fixture({ recordControllerIdentity, journal: {
    append: () => 1, syncThrough: () => new Promise(resolve => { sync = resolve; })
  } });
  const client = { stream: { destroy: jest.fn() } };
  installAdmission(client, { process: processor.handleMessage });
  const ack = jest.fn();
  client.handleMessage({ topic: 'machines/7/telemetry', qos: 1,
    payload: Buffer.from(JSON.stringify({ ...packet(10), series: 'D4G3' })) }, ack);
  await tick();
  expect(ack).not.toHaveBeenCalled();
  expect(recordControllerIdentity).not.toHaveBeenCalled();
  sync();
  await tick();
  expect(ack).toHaveBeenCalledTimes(1);
  expect(recordControllerIdentity).toHaveBeenCalledWith(7, expect.objectContaining({ cnc_series: 'D4G3' }), null, 4);
  expect(processor.stats().identity_pending).toBe(1);
  const stopped = processor.stopSideEffects(500);
  finish();
  await stopped;
  expect(processor.stats().identity_pending).toBe(0);
});

function stalledRedis() {
  let rejectExec, reconnect;
  const attempts = [];
  const redis = {
    isReady: true,
    destroy: jest.fn(() => { redis.isReady = false; rejectExec(new Error('disconnected')); }),
    connect: jest.fn(() => new Promise(resolve => {
      reconnect = () => { redis.isReady = true; resolve(); };
    })),
    multi() {
      const tx = {
        setEx: () => tx,
        publish: (_, value) => { attempts.push(JSON.parse(value).parts_count); return tx; },
        exec: () => attempts.length === 1
          ? new Promise((_, reject) => { rejectExec = reject; }) : Promise.resolve([])
      };
      return tx;
    }
  };
  return { redis, attempts, ready: () => reconnect() };
}

afterEach(() => jest.useRealTimers());
test('stalled Redis socket is closed once before draining the newest snapshots per machine', async () => {
  jest.useFakeTimers();
  const { redis, attempts, ready } = stalledRedis();
  const { processor, records, count } = fixture({ redis, commandTimeoutMs: 50 });
  await processor.handleMessage('7', packet(10), Date.now());
  await processor.handleMessage('8', packet(20), Date.now());
  await processor.handleMessage('7', packet(11), Date.now());
  expect(processor.stats().live_pending).toBe(3);
  await jest.advanceTimersByTimeAsync(50);
  expect(redis.destroy).toHaveBeenCalledTimes(1);
  expect(redis.connect).toHaveBeenCalledTimes(1);
  expect(count).toHaveBeenCalledWith('redis_live_timeout');
  expect(processor.stats()).toMatchObject({ live_reconnecting: true, live_pending: 2, last_publish_ms_ago: null });
  await processor.handleMessage('8', packet(21), Date.now());
  await processor.handleMessage('7', packet(12), Date.now());
  expect(records).toHaveLength(5);
  expect(attempts).toEqual([10]);
  ready();
  await jest.advanceTimersByTimeAsync(25);
  expect(attempts).toEqual([10, 21, 12]);
  expect(processor.stats()).toMatchObject({ live_pending: 0, live_reconnecting: false,
    last_publish_ms_ago: 25, last_cnc_accepted_ms_ago: 25, last_energy_accepted_ms_ago: null });
  await processor.handleMessage('7', { timestamp: new Date().toISOString(), machine: 'VMC7',
    active_power: { total: { parameter: 'Total kW', value: 0.3, unit: 'kW' } } }, Date.now());
  expect(processor.stats()).toMatchObject({ last_cnc_accepted_ms_ago: 25, last_energy_accepted_ms_ago: 0 });
  expect(attempts).toEqual([10, 21, 12]);
});

test('expired live snapshots are discarded after reconnect while durable records remain', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(Math.floor(Date.now() / 1000) * 1000);
  const { redis, attempts, ready } = stalledRedis();
  const { processor, records } = fixture({ redis, commandTimeoutMs: 50, maxStaleMs: 2000 });
  await processor.handleMessage('7', packet(10), Date.now());
  await processor.handleMessage('8', packet(20), Date.now());
  await jest.advanceTimersByTimeAsync(2500);
  ready();
  await jest.advanceTimersByTimeAsync(0);
  await processor.handleMessage('7', packet(11), Date.now());
  expect(records).toHaveLength(3);
  expect(attempts).toEqual([10, 11]);
});

test('shutdown has a finite budget and a late timeout cannot reopen the Redis client', async () => {
  jest.useFakeTimers();
  const { redis } = stalledRedis();
  const { processor } = fixture({ redis, commandTimeoutMs: 50, recordControllerIdentity: () => new Promise(() => {}) });
  await processor.handleMessage('7', { ...packet(10), series: 'D4G3' }, Date.now());
  const stopped = processor.stopSideEffects(25);
  await jest.advanceTimersByTimeAsync(25);
  await stopped;
  await jest.advanceTimersByTimeAsync(50);
  expect(redis.connect).not.toHaveBeenCalled();
});
