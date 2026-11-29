// The stats can tell the Play / App Store app apart from the home-screen web
// app and a browser tab, per device and per signed-in player (Nov 2026).
import { beforeEach, describe, expect, it } from 'vitest';
import { testDb } from './d1';
import { sha256 } from '../src/crypto';
import { postUsage } from '../src/usage';
import { buildReport, deviceLabel } from '../src/report';
import { dateInTimezone } from '../src/daily';
import type { Env } from '../src/types';

let db: ReturnType<typeof testDb>;
let env: Env;
const TZ = 'Australia/Sydney';

beforeEach(async () => {
  db = testDb();
  env = { DB: db, DAILY_TIMEZONE: TZ } as unknown as Env;
  const now = Date.now();
  db.raw.prepare('INSERT INTO users (id, email, display_name, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?)').run('dad', 'dad@example.com', 'Pop550', now, now);
  db.raw.prepare('INSERT INTO auth_tokens (token_hash, user_id, created_at, last_used_at) VALUES (?, ?, ?, ?)').run(await sha256('tok'), 'dad', now, now);
});

const usage = (device: Record<string, unknown>, token?: string) =>
  postUsage(
    new Request('https://x/v1/usage', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ device, events: [{ k: 'open', at: Date.now() }] }),
    }),
    env,
  );
const storeApp = (id: string) => (db.raw.prepare('SELECT store_app FROM devices WHERE device_id = ?').get(id) as { store_app: number }).store_app;

describe('deviceLabel', () => {
  it('names each way of opening the app', () => {
    expect(deviceLabel({ platform: 'android', standalone: 1, store_app: 1 })).toBe('Android Play app');
    expect(deviceLabel({ platform: 'iphone', standalone: 1, store_app: 1 })).toBe('iPhone App Store app');
    expect(deviceLabel({ platform: 'android', standalone: 1, store_app: 0 })).toBe('Android web app');
    expect(deviceLabel({ platform: 'computer', standalone: 0, store_app: 0 })).toBe('Computer browser');
  });
});

describe('POST /v1/usage store_app', () => {
  it('records whichever it was last opened in', async () => {
    await usage({ id: 'phone-0001', platform: 'android', standalone: true, store_app: true });
    expect(storeApp('phone-0001')).toBe(1);
    await usage({ id: 'phone-0001', platform: 'android', standalone: false, store_app: false });
    expect(storeApp('phone-0001')).toBe(0);
  });
  it('an older app that sends no flag counts as not the store app', async () => {
    await usage({ id: 'phone-0002', platform: 'android', standalone: true });
    expect(storeApp('phone-0002')).toBe(0);
  });
});

describe('stats report', () => {
  it("shows how each signed-in player and each account-less device opens it", async () => {
    await usage({ id: 'dad-phone-1', platform: 'android', standalone: true, store_app: true }, 'tok');
    await usage({ id: 'dad-laptop-1', platform: 'computer', standalone: false }, 'tok');
    await usage({ id: 'stranger-01', platform: 'iphone', standalone: false });
    const r = await buildReport(env, dateInTimezone(new Date(), TZ), 7);
    const dad = r.grid.find((g) => g.name === 'Pop550')!;
    expect(dad.via.split(' + ').sort()).toEqual(['Android Play app', 'Computer browser']);
    expect(r.grid.some((g) => g.kind === 'anon' && g.name === 'iPhone browser')).toBe(true);
    expect(r.devices.storeApp).toBe(1);
  });
});
