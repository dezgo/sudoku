import type { Env } from './types';

// Mail goes through Postie (Derek's own mail service, Resend-compatible API)
// when EMAIL_API_URL + EMAIL_API_KEY are set, else straight to Resend.
// Microsoft mailboxes still go via Resend: Microsoft distrusts small new
// senders, and Postie has no Resend fallback key for this domain. If Postie
// can't be reached or refuses, we retry through Resend so codes still arrive.
const MICROSOFT = /@(hotmail|outlook|live|msn)\.[a-z.]+$/i;

export async function sendEmail(env: Env, msg: Record<string, unknown> & { to: string[] }): Promise<void> {
  const body = JSON.stringify({ from: env.EMAIL_FROM, ...msg });
  const viaPostie = !!(env.EMAIL_API_URL && env.EMAIL_API_KEY) && !msg.to.some((t) => MICROSOFT.test(t));
  if (viaPostie) {
    try {
      const res = await post(`${env.EMAIL_API_URL!.replace(/\/$/, '')}/emails`, env.EMAIL_API_KEY!, body);
      if (res.ok) return;
      console.error(`Postie error ${res.status}: ${await res.text()}; falling back to Resend`);
    } catch (e) {
      console.error(`Postie unreachable: ${e}; falling back to Resend`);
    }
  }
  const res = await post('https://api.resend.com/emails', env.RESEND_API_KEY, body);
  if (!res.ok) throw new Error(`Resend error ${res.status}: ${await res.text()}`);
}

function post(url: string, key: string, body: string): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body,
  });
}

export async function sendOtpEmail(env: Env, to: string, code: string): Promise<void> {
  await sendEmail(env, {
    to: [to],
    subject: `Your Sudoku sign-in code: ${code}`,
    text:
      `Your sign-in code is: ${code}\n\n` +
      `It expires in 15 minutes.\n\n` +
      `If you didn't request this, you can ignore this email.`,
  });
}
