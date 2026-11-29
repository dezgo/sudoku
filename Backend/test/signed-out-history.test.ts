// Games played signed out follow the player into their account when they sign in
// (Nov 2026: Dad played the daily for a month without being signed in).
import { beforeEach, describe, expect, it } from 'vitest';
import { testDb } from './d1';
import { sha256 } from '../src/crypto';
import { postScore, solvedAt } from '../src/scores';
import { claimDevice } from '../src/me';
import type { Env } from '../src/types';

const DEVICE = 'a2160e82-a4ac-48de-a6ce-97831c8c691b';
let db: ReturnType<typeof testDb>;
let env: Env;

beforeEach(async () => {
  db = testDb();
  env = { DB: db, DAILY_TIMEZONE: 'Australia/Sydney' } as unknown as Env;
  const now = Date.now();
  db.raw.prepare('INSERT INTO users (id, email, created_at, last_seen_at) VALUES (?, ?, ?, ?)').run('dad', 'dad@example.com', now, now);
  db.raw.prepare('INSERT INTO auth_tokens (token_hash, user_id, created_at, last_used_at) VALUES (?, ?, ?, ?)').run(await sha256('tok'), 'dad', now, now);
  db.raw.prepare("INSERT INTO daily_puzzles VALUES (20261118, '2026-11-18', 'medium', '[]', '[]', 0)").run();
});

const call = (path: string, body: unknown, token: string | null = 'tok') =>
  new Request(`https://x/v1/${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });

const score = { puzzle_id: 20261118, elapsed_seconds: 300, mistakes: 1, hints_used: 0, pencil_assists_used: 0, highlight_mistakes_was_on: false, highlight_rules_was_on: false };
const storedAt = () => (db.raw.prepare('SELECT completed_at FROM scores WHERE user_id = ?').get('dad') as { completed_at: number }).completed_at;

describe('solvedAt', () => {
  const now = Date.UTC(2026, 10, 29, 4);
  it('keeps a believable solve time', () => {
    const t = Date.UTC(2026, 10, 18, 5);
    expect(solvedAt(20261118, t, now)).toBe(t);
  });
  it('allows the evening before in UTC (Sydney is ahead)', () => {
    const t = Date.UTC(2026, 10, 17, 14);
    expect(solvedAt(20261118, t, now)).toBe(t);
  });
  it('falls back to now when missing, too early or in the future', () => {
    expect(solvedAt(20261118, undefined, now)).toBe(now);
    expect(solvedAt(20261118, Date.UTC(2026, 10, 10), now)).toBe(now);
    expect(solvedAt(20261118, now + 60_000, now)).toBe(now);
    expect(solvedAt(20261118, 'yesterday', now)).toBe(now);
  });
});

describe('POST /v1/scores with a queued solve time', () => {
  it('lands on the day it was solved', async () => {
    const t = Date.UTC(2026, 10, 18, 5);
    expect((await postScore(call('scores', { ...score, completed_at: t }), env)).status).toBe(200);
    expect(storedAt()).toBe(t);
  });
  it('an old client that sends no time still gets now', async () => {
    const before = Date.now();
    await postScore(call('scores', score), env);
    expect(storedAt()).toBeGreaterThanOrEqual(before);
  });
});

describe('POST /v1/me/claim-device', () => {
  const play = (user: string, ref: string, at: number) =>
    db.raw.prepare("INSERT INTO plays (user_id, puzzle_ref, mode, difficulty, completed_at) VALUES (?, ?, 'daily', 'medium', ?)").run(user, ref, at);
  const plays = (user: string) => db.raw.prepare('SELECT puzzle_ref FROM plays WHERE user_id = ? ORDER BY puzzle_ref').all(user);

  it("moves the device's signed-out games and usage to the account", async () => {
    play(`anon:${DEVICE}`, 'd:20261118', 1000);
    play(`anon:${DEVICE}`, 'd:20261119', 2000);
    play('anon:someone-elses-phone', 'd:20261118', 1500);
    db.raw.prepare("INSERT INTO devices (device_id, platform, first_seen_at, last_seen_at) VALUES (?, 'android', 0, 0)").run(DEVICE);
    db.raw.prepare("INSERT INTO usage_events (device_id, kind, day, created_at) VALUES (?, 'open', '2026-11-18', 0)").run(DEVICE);

    const r = await claimDevice(call('me/claim-device', { device_id: DEVICE }), env);
    expect(await r.json()).toEqual({ plays: 2 });
    expect(plays('dad')).toEqual([{ puzzle_ref: 'd:20261118' }, { puzzle_ref: 'd:20261119' }]);
    expect(plays(`anon:${DEVICE}`)).toEqual([]);
    expect(plays('anon:someone-elses-phone')).toHaveLength(1);
    expect(db.raw.prepare('SELECT user_id FROM devices').get()).toEqual({ user_id: 'dad' });
    expect(db.raw.prepare('SELECT user_id FROM usage_events').get()).toEqual({ user_id: 'dad' });
  });

  it('a game already on the account is not duplicated', async () => {
    play('dad', 'd:20261118', 1000);
    play(`anon:${DEVICE}`, 'd:20261118', 1000);
    await claimDevice(call('me/claim-device', { device_id: DEVICE }), env);
    expect(plays('dad')).toHaveLength(1);
    expect(plays(`anon:${DEVICE}`)).toEqual([]);
  });

  it('leaves a device someone else already signed in on alone', async () => {
    db.raw.prepare("INSERT INTO devices (device_id, user_id, first_seen_at, last_seen_at) VALUES (?, 'mum', 0, 0)").run(DEVICE);
    await claimDevice(call('me/claim-device', { device_id: DEVICE }), env);
    expect(db.raw.prepare('SELECT user_id FROM devices').get()).toEqual({ user_id: 'mum' });
  });

  it('needs a sign-in and a real device id', async () => {
    expect((await claimDevice(call('me/claim-device', { device_id: DEVICE }, null), env)).status).toBe(401);
    expect((await claimDevice(call('me/claim-device', { device_id: 'x' }), env)).status).toBe(400);
  });
});
