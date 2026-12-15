import { createClient } from 'redis';
import dotenv from 'dotenv';
import { redisTls } from './src/lib/database-tls.js';

dotenv.config();

export const redis = createClient({
  disableOfflineQueue: true,
  commandsQueueMaxLength: 128,
  socket: {
    ...redisTls(),
    host: process.env.REDIS_HOST,
    port: Number(process.env.REDIS_PORT),
    // exponential backoff, capped at 5s — never give up
    reconnectStrategy: (retries) => Math.min(retries * 100, 5000),
    connectTimeout: 5000,
    keepAlive: 15_000
  },
  password: process.env.REDIS_PASSWORD
});

redis.on('error',      err => console.error(JSON.stringify({ t: new Date().toISOString(), level: 'error', msg: 'redis error', error: err.message })));
redis.on('reconnecting', () => console.warn(JSON.stringify({ t: new Date().toISOString(), level: 'warn',  msg: 'redis reconnecting' })));
redis.on('ready',        () => console.log(JSON.stringify({ t: new Date().toISOString(), level: 'info',  msg: 'redis ready' })));
let quitting = false;
redis.on('end', () => {
  const t = new Date().toISOString();
  if (quitting) console.log(JSON.stringify({ t, level: 'info', msg: 'redis closed during shutdown' }));
  else console.warn(JSON.stringify({ t, level: 'warn', msg: 'redis connection closed' }));
});

export async function quitRedis() {
  quitting = true;
  try { await redis.quit(); }
  finally { quitting = false; }
}

// The journal and database remain available while Redis reconnects.
redis.connect().catch(err => console.error(JSON.stringify({ t: new Date().toISOString(), level: 'error', msg: 'redis initial connection failed', error: err.message })));
