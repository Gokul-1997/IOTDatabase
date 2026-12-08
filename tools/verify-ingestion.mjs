// Disposable Unix-socket-only PostgreSQL cluster. Never loads .env or contacts configured services.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import pg from 'pg';
import { createJournal } from '../src/lib/journal.js';
import { createFlusher } from '../src/lib/flusher.js';
import { createMessageProcessor } from '../src/lib/message-processor.js';
import { telemetryInsert, TELEMETRY_COLUMNS } from '../buffer.js';
import { METER_FIELDS } from '../src/lib/power-signals.js';
import { alarmKey, alarmTransition, writeAlarmTransition } from '../src/lib/alarm-transition.js';
import { verifyMeterBatches } from './verify-meter-batch.mjs';

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cnc-pg-ingest-'));
const binary = name => ['/opt/homebrew/bin', '/usr/lib/postgresql/18/bin', '/usr/lib/postgresql/17/bin', '/usr/bin']
  .map(dir => path.join(dir, name)).find(file => fs.existsSync(file));
assert.ok(binary('initdb') && binary('postgres'), 'Local PostgreSQL binaries required');
let server, pool, journal;
try {
  const data = path.join(directory, 'data');
  const initialization = spawnSync(binary('initdb'), ['-D', data, '-A', 'trust', '--no-locale', '--encoding=UTF8'], { encoding: 'utf8' });
  assert.equal(initialization.status, 0, initialization.stderr);
  server = spawn(binary('postgres'), ['-D', data, '-k', directory, '-p', '5432', '-c', 'listen_addresses='], { stdio: 'ignore' });
  pool = new pg.Pool({ host: directory, port: 5432, user: os.userInfo().username, database: 'postgres', max: 4 });
  const until = Date.now() + 10_000;
  while (true) {
    try { await pool.query('SELECT 1'); break; }
    catch (error) { if (Date.now() > until) throw error; await new Promise(r => setTimeout(r, 50)); }
  }
  const json = new Set(['fan_status', 'extra_axes', 'apc_battery_status']);
  const text = new Set(['machine_status', 'mode']);
  await pool.query(`CREATE TABLE telemetry_raw (${TELEMETRY_COLUMNS.filter(column => column !== 'controller_downtime_value').map(column =>
    `${column} ${column === 'received_at' ? 'timestamptz' : column === 'alarm' ? 'boolean' : json.has(column) ? 'jsonb' : text.has(column) ? 'text' : 'double precision'}`).join(',')});
    CREATE TABLE companies(id int PRIMARY KEY);
    CREATE TABLE users(id int PRIMARY KEY);
    INSERT INTO companies VALUES(4);
    CREATE TABLE notifications(id bigserial PRIMARY KEY,company_id int,user_id int);
    CREATE TABLE machines(id int PRIMARY KEY,company_id int NOT NULL,plant_id int,is_active boolean DEFAULT true,UNIQUE(company_id,id));
    INSERT INTO machines(id,company_id) VALUES(7,4);
    CREATE TABLE components(id serial PRIMARY KEY,company_id int,plant_id int,machine_id int,
      part_name varchar(100),part_number varchar(50),operation_number varchar(50),
      cycle_time interval,cycle_time_seconds int NOT NULL DEFAULT 0,target int,multiplication_factor int);
    CREATE TABLE telemetry_late(machine_id int, company_id int, device_time bigint, received_at timestamptz, reason text, payload jsonb);
    CREATE TABLE production_hourly(company_id int, machine_id int, shift_id int, hour_start timestamptz,
      run_seconds int, idle_seconds int, manual_seconds int, produced_qty int, energy_kwh double precision,
      PRIMARY KEY(machine_id, shift_id, hour_start));
    CREATE TABLE ingest_checkpoint(collector_id text PRIMARY KEY, last_seq bigint NOT NULL, updated_at timestamptz DEFAULT now());
    CREATE TABLE machine_alarms(id bigserial PRIMARY KEY, company_id int, machine_id int, shift_id int,
      alarm_type varchar(50), alarm_code varchar(50), severity varchar(20), message text, started_at timestamptz, created_at timestamptz, ended_at timestamptz,
      notification_continuity_started_at timestamptz);
    CREATE UNIQUE INDEX alarm_open ON machine_alarms(machine_id, COALESCE(alarm_code, alarm_type)) WHERE ended_at IS NULL;
    CREATE TABLE energy_meter_readings(machine_id int, company_id int, read_at timestamptz,
      received_at timestamptz NOT NULL DEFAULT now(),
      ${METER_FIELDS.map(([column]) => `${column} ${column === 'aux_interrupts' ? 'integer' : /^(?:kwh_|kvarh_|kvah_|run_hours$)/.test(column) ? 'double precision' : 'real'}`).join(',')},
      PRIMARY KEY(machine_id,read_at));`);
  const migration = fs.readFileSync(new URL('../../Backend/src/migrations/043_ingest_gaps.sql', import.meta.url), 'utf8');
  await pool.query('CREATE ROLE machine_api_user NOLOGIN');
  await pool.query(migration); await pool.query(migration); // additive/idempotent
  await pool.query(fs.readFileSync(new URL('../../Backend/src/migrations/047_alarm_notifications.sql', import.meta.url), 'utf8'));
  await pool.query(fs.readFileSync(new URL('../../Backend/src/migrations/048_alarm_notification_policies.sql', import.meta.url), 'utf8'));
  await pool.query(fs.readFileSync(new URL('../../Backend/src/migrations/063_sparse_energy_observations.sql', import.meta.url), 'utf8'));
  const downtimeMigration = fs.readFileSync(new URL('../../Backend/src/migrations/067_controller_downtime_value.sql', import.meta.url), 'utf8');
  await pool.query(downtimeMigration); await pool.query(downtimeMigration);
  await pool.query(fs.readFileSync(new URL('../../Backend/src/migrations/075_machine_component_observations.sql', import.meta.url), 'utf8'));
  const rights = (await pool.query(`SELECT has_table_privilege('machine_api_user','ingest_gaps','SELECT') AS can_read,
    has_table_privilege('machine_api_user','ingest_gaps','INSERT') AS can_insert,
    has_table_privilege('machine_api_user','ingest_gaps','UPDATE') AS can_update,
    has_table_privilege('machine_api_user','ingest_gaps','DELETE') AS can_delete`)).rows[0];
  assert.deepEqual(rights, { can_read: true, can_insert: true, can_update: false, can_delete: false });
  const eventRights = (await pool.query(`SELECT has_table_privilege('machine_api_user','alarm_notification_events','SELECT') AS can_read,
    has_table_privilege('machine_api_user','alarm_notification_events','INSERT') AS can_insert,
    has_table_privilege('machine_api_user','alarm_notification_events','UPDATE') AS can_update,
    has_table_privilege('machine_api_user','alarm_notification_events','DELETE') AS can_delete`)).rows[0];
  assert.deepEqual(eventRights, { can_read: true, can_insert: true, can_update: false, can_delete: false });
  journal = createJournal({ dir: path.join(directory, 'journal') }); journal.open();
  const shifts = { shiftFor: () => 1, shiftsOf: () => [{ id: 1, start: 0, end: 86399 }] };
  const machine = { id: 7, company_id: 4 };
  const processor = createMessageProcessor({ journal, shifts, lookupMachine: async () => machine,
    hydrate: async () => null, redis: { isReady: false } });
  const now = Date.now(), time = Math.floor(now / 1000);
  const component = { part_name: 'Valve body', part_number: '00452-A', operation_number: 'OP20',
    cycle_time_seconds: 45, target: 160, multiplication_factor: 2 };
  await processor.handleMessage('device', { time: time - 2, machine_status: 'RUN', parts_count: 100, downtime: 0, component }, now);
  let down = true, loseCommitReply = true;
  const unreliablePool = { connect: async () => {
    if (down) throw new Error('simulated outage');
    const client = await pool.connect();
    return { release: error => client.release(error), query: async (sql, values) => {
      const result = await client.query(sql, values);
      if (sql === 'COMMIT' && loseCommitReply) { loseCommitReply = false; throw new Error('lost COMMIT response'); }
      return result;
    } };
  } };
  const flusher = createFlusher({ pool: unreliablePool, journal, collectorId: 'isolated-test', telemetryInsert });
  await assert.rejects(flusher.pass(), /outage/);
  await processor.handleMessage('device', { time: time - 1, machine_status: 'STOP', parts_count: 101,
    downtime: 4,
    stat_alarm: 1, pmc_alarm: { alarms: [{ code: 'SV0401', type: 'SV', severity: 'CRITICAL' }] },
    powerdata: { total_kw: 12, total_active_energy_kwh: 120 } }, now);
  await processor.handleMessage('device', { time, machine_status: 'RUN', parts_count: 102, component }, now);
  down = false;
  await assert.rejects(flusher.pass(), /lost COMMIT response/);
  await flusher.pass();
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM telemetry_raw')).rows[0].n, 3);
  assert.deepEqual((await pool.query(`SELECT c.part_number, c.cycle_time_seconds, c.target, c.multiplication_factor, s.details
    FROM components c JOIN machine_component_state s ON s.component_id=c.id`)).rows, [{
    part_number: '00452-A', cycle_time_seconds: 45, target: 160, multiplication_factor: 2, details: component
  }]);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM components')).rows[0].n, 1);
  assert.deepEqual((await pool.query('SELECT controller_downtime_value FROM telemetry_raw ORDER BY device_time')).rows
    .map(row => row.controller_downtime_value), [0, 4, null]);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM energy_meter_readings')).rows[0].n, 1);
  const alarm = (await pool.query('SELECT * FROM machine_alarms')).rows;
  assert.equal(alarm.length, 1); assert.equal(alarm[0].alarm_code, 'SV0401'); assert.ok(alarm[0].ended_at);
  const alarmEvents = (await pool.query('SELECT * FROM alarm_notification_events')).rows;
  assert.equal(alarmEvents.length, 1);
  assert.equal(alarmEvents[0].alarm_id, alarm[0].id);
  assert.equal(alarmEvents[0].severity_class, 'critical');
  assert.equal(alarmEvents[0].occurred_at.getTime(), (time - 1) * 1000);
  assert.equal(alarmEvents[0].received_at.getTime(), now);
  assert.equal((await pool.query('SELECT sum(produced_qty)::int AS n FROM production_hourly')).rows[0].n, 2);
  assert.equal(journal.stats().pending, 0);
  // Reconnect across a day: preserve provenance; no inferred shift allocation.
  await processor.handleMessage('device', { time: time + 86400, machine_status: 'RUN', parts_count: 110 }, now + 86400_000);
  await flusher.pass();
  const gap = (await pool.query('SELECT * FROM ingest_gaps')).rows[0];
  assert.equal(gap.unallocated_parts, 8); assert.equal(Number(gap.gap_seconds), 86400);
  assert.equal((await pool.query('SELECT sum(produced_qty)::int AS n FROM production_hourly')).rows[0].n, 2);
  await assert.rejects(pool.query(`INSERT INTO ingest_gaps SELECT collector_id || '-foreign',journal_seq,99,machine_id,
    last_observed_at,resumed_at,gap_seconds,known_state_seconds,unallocated_parts,unallocated_energy_kwh,reason,received_at FROM ingest_gaps`),
  error => error.code === '23503');

  // Use the real production VARCHAR limits: these used to quarantine the entire reading.
  const common = 'Hydraulic controller safety pressure circuit: '.repeat(2);
  const longAlarms = [{ alarm_type: `${common}one` }, { alarm_type: `${common}two` },
    { alarm_type: '🚨'.repeat(51), alarm_code: 'SV-UNICODE', alarm_message: 'Controller diagnostic: '.repeat(100) }];
  const transitionBase = { companyId: 4, machineId: 7, shiftId: 1, deviceTime: time + 86401 };
  await writeAlarmTransition(pool, alarmTransition({ ...transitionBase, prev: null, alarms: longAlarms, isAlarm: true }));
  const open = (await pool.query('SELECT * FROM machine_alarms WHERE ended_at IS NULL ORDER BY id')).rows;
  assert.equal(open.length, 3);
  assert.equal(open[0].alarm_type, alarmKey(longAlarms[0]));
  assert.equal(open[1].alarm_type, alarmKey(longAlarms[1]));
  assert.notEqual(open[0].alarm_type, open[1].alarm_type);
  for (let i = 0; i < longAlarms.length; i++) {
    assert.equal(Array.from(open[i].alarm_type).length, 50);
    assert.ok(open[i].message.includes(longAlarms[i].alarm_type));
  }
  assert.ok(open[2].message.includes(longAlarms[2].alarm_message));
  // One long description clears while the other with the same prefix stays active.
  const keep = longAlarms.slice(1);
  await writeAlarmTransition(pool, alarmTransition({ ...transitionBase, deviceTime: transitionBase.deviceTime + 1,
    prev: { alarm: true, alarm_codes: longAlarms.map(alarmKey) }, alarms: keep, isAlarm: true }));
  assert.deepEqual((await pool.query('SELECT COALESCE(alarm_code,alarm_type) AS key FROM machine_alarms WHERE ended_at IS NULL ORDER BY id')).rows.map(r => r.key), keep.map(alarmKey));
  // Reappearing is a new period; the unchanged alarm keeps its original start.
  await writeAlarmTransition(pool, alarmTransition({ ...transitionBase, deviceTime: transitionBase.deviceTime + 2,
    prev: { alarm: true, alarm_codes: keep.map(alarmKey) }, alarms: longAlarms, isAlarm: true }));
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM machine_alarms WHERE alarm_type=$1', [alarmKey(longAlarms[0])])).rows[0].n, 2);
  // Restart reconciliation with just the second description closes only stale keys.
  await writeAlarmTransition(pool, alarmTransition({ ...transitionBase, deviceTime: transitionBase.deviceTime + 3,
    prev: null, alarms: [longAlarms[1]], isAlarm: true }));
  assert.deepEqual((await pool.query('SELECT alarm_type FROM machine_alarms WHERE ended_at IS NULL')).rows.map(r => r.alarm_type), [alarmKey(longAlarms[1])]);
  const longCodes = [{ alarm_type: 'Controller alarm', alarm_code: 'C'.repeat(60) + 'one' },
    { alarm_type: 'Controller alarm', alarm_code: 'C'.repeat(60) + 'two' }];
  await writeAlarmTransition(pool, alarmTransition({ ...transitionBase, deviceTime: transitionBase.deviceTime + 4,
    prev: null, alarms: longCodes, isAlarm: true }));
  const codes = (await pool.query('SELECT alarm_code,message FROM machine_alarms WHERE ended_at IS NULL ORDER BY id')).rows;
  assert.equal(codes.length, 2);
  assert.notEqual(codes[0].alarm_code, codes[1].alarm_code);
  assert.equal(Array.from(codes[0].alarm_code).length, 50);
  assert.ok(codes[0].message.includes(longCodes[0].alarm_code));
  await writeAlarmTransition(pool, alarmTransition({ ...transitionBase, deviceTime: transitionBase.deviceTime + 5,
    prev: { alarm: true, alarm_codes: longCodes.map(alarmKey) }, alarms: [longCodes[1]], isAlarm: true }));
  assert.deepEqual((await pool.query('SELECT alarm_code FROM machine_alarms WHERE ended_at IS NULL')).rows.map(r => r.alarm_code), [alarmKey(longCodes[1])]);

  // Long standalone energy gaps must pass the real CHECK constraint instead
  // of quarantining an otherwise valid measurement. Late fields then repair
  // only the electrical source; the live CNC state and hourly parts stay put.
  await processor.handleMessage('device', { time: time + 86410, EnergyFormatted: 121 }, (time + 86410) * 1000);
  await flusher.pass();
  const energyGap = (await pool.query('SELECT * FROM ingest_gaps WHERE known_state_seconds=0')).rows[0];
  assert.equal(energyGap.reason, 'observations_missing');
  assert.equal(Number(energyGap.unallocated_energy_kwh), 1);
  const beforeLate = processor.state(7);
  const receipt = (time + 86411) * 1000;
  await processor.handleMessage('device', { time: time + 86300, EnergyFormatted: 120.5 }, receipt);
  await flusher.pass();
  const lateMeter = (await pool.query('SELECT * FROM energy_meter_readings WHERE read_at=to_timestamp($1)', [time + 86300])).rows[0];
  assert.equal(Number(lateMeter.kwh_total), 120.5);
  assert.equal(lateMeter.standalone, true);
  const lateAudit = (await pool.query('SELECT * FROM telemetry_late WHERE device_time=$1', [time + 86300])).rows[0];
  assert.equal(lateAudit.reason, 'out_of_order');
  assert.equal(lateAudit.received_at.getTime(), receipt);
  assert.deepEqual(processor.state(7), beforeLate);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM telemetry_raw')).rows[0].n, 4);
  assert.equal((await pool.query('SELECT sum(produced_qty)::int AS n FROM production_hourly')).rows[0].n, 2);
  assert.equal(flusher.stats().bad_records, 0);
  const batchClient = await pool.connect();
  let batchResult;
  try { batchResult = await verifyMeterBatches(batchClient); } finally { batchClient.release(); }
  console.log('PASS disposable PostgreSQL: raw + hourly + alarm open/close + durable priority event + meter commit exactly once through Redis outage, DB outage and lost COMMIT reply; 043/048 tenant integrity and collector grants; short critical outbox survives clear; real VARCHAR(50) alarm fields preserve Unicode and full text, distinguish long labels, close, reopen and reconcile; sparse long gaps meet the actual CHECK constraint; late meter fields preserve event/receipt provenance without live CNC effects.');
  console.log(JSON.stringify({ result: 'PASS meter batch equivalence', ...batchResult }));
} finally {
  journal?.close();
  await pool?.end();
  if (server) {
    server.kill('SIGTERM');
    await new Promise(resolve => server.exitCode !== null ? resolve() : server.once('exit', resolve));
  }
  fs.rmSync(directory, { recursive: true, force: true });
}
