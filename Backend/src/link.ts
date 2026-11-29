// Sign in a new device from one that's already signed in (Nov 2026).
//
//   POST /v1/auth/link            new device: { platform } → { code, secret, expires_at }
//   POST /v1/auth/link/poll       new device: { code, secret } → { status: 'waiting' }
//                                   or { status: 'approved', token, user, needs_display_name } (once)
//   GET  /v1/auth/link/:code      signed-in device: what's asking → { platform }
//   POST /v1/auth/link/approve    signed-in device: { code } → 204
//
// The new device shows the code as a QR (…/play/?link=CODE) and as text. The
// QR is read by the signed-in app itself, not the phone's camera app: on
// iPhone the camera opens Safari, which isn't where they're signed in.
// Seeing the code isn't enough to take the sign-in: collecting it needs the
// secret, which never leaves the new device.

import type { Env } from './types';
import { jsonError, jsonOk, readJson } from './http';
import { requireAuth } from './auth';
import { generateBearerToken, generateInviteCode, sha256 } from './crypto';

export const LINK_TTL_MS = 5 * 60 * 1000;
const PLATFORMS = new Set(['iphone', 'ipad', 'android', 'computer']);
// Plenty for real use; stops a script filling the table.
const MAX_LIVE = 500;

/** "k7p-4qm", "K7P 4QM", a full …?link=K7P4QM url → "K7P4QM". */
export function normaliseCode(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const m = /[?&]link=([A-Za-z0-9 -]+)/.exec(raw);
  const code = (m ? m[1]! : raw).toUpperCase().replace(/[^A-Z0-9]/g, '');
  return /^[2-9A-HJKMNP-Z]{6}$/.test(code) ? code : null;
}

export async function linkStart(req: Request, env: Env): Promise<Response> {
  const body = await readJson<{ platform?: unknown }>(req);
  const platform = typeof body?.platform === 'string' && PLATFORMS.has(body.platform) ? body.platform : null;
  const now = Date.now();
  await env.DB.prepare('DELETE FROM device_links WHERE expires_at < ?').bind(now).run();
  const live = await env.DB.prepare('SELECT COUNT(*) AS n FROM device_links').first<{ n: number }>();
  if ((live?.n ?? 0) >= MAX_LIVE) return jsonError(429, 'rate_limited');

  const secret = generateBearerToken();
  const expiresAt = now + LINK_TTL_MS;
  for (let i = 0; i < 5; i++) {
    const code = generateInviteCode();
    const r = await env.DB.prepare(
      'INSERT OR IGNORE INTO device_links (code, secret_hash, platform, created_at, expires_at) VALUES (?, ?, ?, ?, ?)',
    )
      .bind(code, await sha256(secret), platform, now, expiresAt)
      .run();
    if (r.meta.changes) return jsonOk({ code, secret, expires_at: expiresAt }, 201);
  }
  return jsonError(500, 'no_code');
}

export async function linkPoll(req: Request, env: Env): Promise<Response> {
  const body = await readJson<{ code?: unknown; secret?: unknown }>(req);
  const code = normaliseCode(body?.code);
  if (!code || typeof body?.secret !== 'string') return jsonError(400, 'bad_request');
  const row = await env.DB.prepare('SELECT secret_hash, user_id, expires_at FROM device_links WHERE code = ?')
    .bind(code)
    .first<{ secret_hash: string; user_id: string | null; expires_at: number }>();
  if (!row || row.expires_at < Date.now() || row.secret_hash !== (await sha256(body.secret))) {
    return jsonError(410, 'expired');
  }
  if (!row.user_id) return jsonOk({ status: 'waiting' });

  // Collect once: whoever deletes the row gets the sign-in.
  const del = await env.DB.prepare('DELETE FROM device_links WHERE code = ? AND user_id IS NOT NULL').bind(code).run();
  if (!del.meta.changes) return jsonError(410, 'expired');
  const user = await env.DB.prepare('SELECT id, display_name FROM users WHERE id = ?')
    .bind(row.user_id)
    .first<{ id: string; display_name: string | null }>();
  if (!user) return jsonError(410, 'expired');
  const now = Date.now();
  const token = generateBearerToken();
  await env.DB.batch([
    env.DB.prepare('INSERT INTO auth_tokens (token_hash, user_id, created_at, last_used_at) VALUES (?, ?, ?, ?)').bind(
      await sha256(token),
      user.id,
      now,
      now,
    ),
    env.DB.prepare('UPDATE users SET last_seen_at = ? WHERE id = ?').bind(now, user.id),
  ]);
  return jsonOk({ status: 'approved', token, user, needs_display_name: user.display_name === null });
}

async function liveRow(env: Env, code: string) {
  const row = await env.DB.prepare('SELECT platform, user_id, expires_at FROM device_links WHERE code = ?')
    .bind(code)
    .first<{ platform: string | null; user_id: string | null; expires_at: number }>();
  return row && row.expires_at >= Date.now() && !row.user_id ? row : null;
}

export async function linkLookup(req: Request, env: Env, rawCode: string): Promise<Response> {
  const auth = await requireAuth(req, env);
  if (auth instanceof Response) return auth;
  const code = normaliseCode(rawCode);
  const row = code ? await liveRow(env, code) : null;
  if (!row) return jsonError(404, 'not_found');
  return jsonOk({ platform: row.platform });
}

export async function linkApprove(req: Request, env: Env): Promise<Response> {
  const auth = await requireAuth(req, env);
  if (auth instanceof Response) return auth;
  const body = await readJson<{ code?: unknown }>(req);
  const code = normaliseCode(body?.code);
  if (!code) return jsonError(404, 'not_found');
  const r = await env.DB.prepare('UPDATE device_links SET user_id = ? WHERE code = ? AND user_id IS NULL AND expires_at >= ?')
    .bind(auth.user_id, code, Date.now())
    .run();
  if (!r.meta.changes) return jsonError(404, 'not_found');
  return new Response(null, { status: 204 });
}
