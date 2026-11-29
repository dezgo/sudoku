// Sign in a new device by scanning (or typing) a code on a signed-in phone.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { testDb } from './d1';
import { sha256 } from '../src/crypto';
import { LINK_TTL_MS, linkApprove, linkLookup, linkPoll, linkStart, normaliseCode } from '../src/link';
import { requireAuth } from '../src/auth';
import type { Env } from '../src/types';

let db: ReturnType<typeof testDb>;
let env: Env;

beforeEach(async () => {
  vi.useRealTimers();
  db = testDb();
  env = { DB: db, DAILY_TIMEZONE: 'Australia/Sydney' } as unknown as Env;
  const now = Date.now();
  db.raw.prepare('INSERT INTO users (id, email, display_name, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?)').run('derek', 'd@example.com', 'Derek', now, now);
  db.raw.prepare('INSERT INTO auth_tokens (token_hash, user_id, created_at, last_used_at) VALUES (?, ?, ?, ?)').run(await sha256('phone-token'), 'derek', now, now);
});

const req = (method: string, path: string, body?: unknown, token?: string) =>
  new Request(`https://x/v1/${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

async function start() {
  const r = await linkStart(req('POST', 'auth/link', { platform: 'computer' }), env);
  expect(r.status).toBe(201);
  return (await r.json()) as { code: string; secret: string; expires_at: number };
}
const poll = async (code: string, secret: string) => {
  const r = await linkPoll(req('POST', 'auth/link/poll', { code, secret }), env);
  return { status: r.status, body: (await r.json()) as Record<string, unknown> };
};
const approve = (code: string, token = 'phone-token') => linkApprove(req('POST', 'auth/link/approve', { code }, token), env);

describe('normaliseCode', () => {
  it('accepts the code however it was typed or scanned', () => {
    expect(normaliseCode('k7p 4qm')).toBe('K7P4QM');
    expect(normaliseCode('K7P-4QM')).toBe('K7P4QM');
    expect(normaliseCode('https://sudokucrew.com/play/?link=K7P4QM')).toBe('K7P4QM');
  });
  it('rejects anything that could not be a code', () => {
    expect(normaliseCode('K7P4Q')).toBeNull();
    expect(normaliseCode('K7P4QL')).toBeNull(); // L is never used
    expect(normaliseCode(42)).toBeNull();
  });
});

describe('device link', () => {
  it('signs the new device in once the phone approves, and only once', async () => {
    const { code, secret } = await start();
    expect(await poll(code, secret)).toEqual({ status: 200, body: { status: 'waiting' } });

    const look = await linkLookup(req('GET', `auth/link/${code}`, undefined, 'phone-token'), env, code);
    expect(await look.json()).toEqual({ platform: 'computer' });
    expect((await approve(code.toLowerCase())).status).toBe(204);

    const got = await poll(code, secret);
    expect(got.body.status).toBe('approved');
    expect(got.body.user).toEqual({ id: 'derek', display_name: 'Derek' });
    // The new token is a real sign-in for the same account.
    const who = await requireAuth(new Request('https://x', { headers: { authorization: `Bearer ${got.body.token}` } }), env);
    expect(who).toEqual({ user_id: 'derek' });
    expect(got.body.token).not.toBe('phone-token');

    expect((await poll(code, secret)).status).toBe(410);
  });

  it('seeing the code is not enough to collect the sign-in', async () => {
    const { code } = await start();
    await approve(code);
    expect((await poll(code, 'guessed-secret')).status).toBe(410);
  });

  it('needs a signed-in device to approve or look up', async () => {
    const { code } = await start();
    expect((await linkApprove(req('POST', 'auth/link/approve', { code }), env)).status).toBe(401);
    expect((await approve(code, 'wrong-token')).status).toBe(401);
    expect((await linkLookup(req('GET', 'x'), env, code)).status).toBe(401);
  });

  it('a code can only be approved once', async () => {
    const { code } = await start();
    expect((await approve(code)).status).toBe(204);
    expect((await approve(code)).status).toBe(404);
  });

  it('unknown and expired codes are refused', async () => {
    expect((await approve('ABCDEF')).status).toBe(404);
    const { code, secret } = await start();
    vi.useFakeTimers({ now: Date.now() + LINK_TTL_MS + 1000 });
    expect((await approve(code)).status).toBe(404);
    expect((await poll(code, secret)).status).toBe(410);
  });
});
