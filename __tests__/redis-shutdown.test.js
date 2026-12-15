import { EventEmitter } from 'node:events';
import { jest } from '@jest/globals';

const client = new EventEmitter();
client.connect = async () => {};
client.quit = async () => { client.emit('end'); };
jest.unstable_mockModule('redis', () => ({ createClient: () => client }));
jest.unstable_mockModule('dotenv', () => ({ default: { config: () => {} } }));
const { quitRedis } = await import('../redis.js');

afterEach(() => jest.restoreAllMocks());

test('only an intentional Redis shutdown changes the close warning to info', async () => {
  const info = jest.spyOn(console, 'log').mockImplementation(() => {});
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  client.emit('end');
  await quitRedis();
  client.emit('end');
  expect(info).toHaveBeenCalledTimes(1);
  expect(JSON.parse(info.mock.calls[0][0])).toMatchObject({ level: 'info', msg: 'redis closed during shutdown' });
  expect(warn).toHaveBeenCalledTimes(2);
  for (const [line] of warn.mock.calls) expect(JSON.parse(line).level).toBe('warn');
});
