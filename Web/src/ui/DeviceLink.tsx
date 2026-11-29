// Sign in a new device from one that's already signed in (Nov 2026).
//
// The new device (say a computer) shows a QR code and a short code. On the
// phone that's signed in: Settings → "Sign in another device" → scan it, or
// type the code, then confirm. The new device is checking every couple of
// seconds and signs itself in once approved. See Backend/src/link.ts.

import { useEffect, useRef, useState } from 'preact/hooks';
import { store, useStore } from '../app/store';
import { ApiError, api } from '../lib/api';
import { platform } from '../lib/usage';
import { QrCode } from './InviteQr';
import { Sheet } from './Sheet';
import { Icon } from './icons';

const POLL_MS = 2000;

/** "K7P4QM" → "K7P 4QM": easier to read out and type. */
export const showCode = (c: string) => `${c.slice(0, 3)} ${c.slice(3)}`;

const normalise = (raw: string): string | null => {
  const m = /[?&]link=([A-Za-z0-9 -]+)/.exec(raw);
  const c = (m ? m[1]! : raw).toUpperCase().replace(/[^A-Z0-9]/g, '');
  return /^[2-9A-HJKMNP-Z]{6}$/.test(c) ? c : null;
};

const DEVICE_WORD: Record<string, string> = { computer: 'computer', android: 'Android phone', iphone: 'iPhone', ipad: 'iPad' };

/**
 * The scanner needs a camera the page may use. The iPhone app only allows it
 * from 2.1 (it says "SudokuCrewCamera" in its user agent); older iPhone app
 * builds would be refused, so they get the typed code only.
 */
function canScan(): boolean {
  const ua = navigator.userAgent;
  if (/SudokuCrewApp\/ios/.test(ua) && !/SudokuCrewCamera\//.test(ua)) return false;
  return !!navigator.mediaDevices?.getUserMedia;
}

// ---------- On the new device ----------

/**
 * The QR and code to scan from a signed-in phone. Calls onSignedIn once the
 * phone approves; a fresh code replaces an expired one while it's showing.
 */
export function PhoneSignIn({ onSignedIn }: { onSignedIn: (needsName: boolean) => void }) {
  const [link, setLink] = useState<{ code: string; secret: string; expires_at: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const done = useRef(false);

  useEffect(() => {
    let stop = false;
    let timer = 0;
    let current: { code: string; secret: string; expires_at: number } | null = null;
    const fresh = async () => {
      try {
        current = await api.linkStart(platform());
        if (!stop) {
          setLink(current);
          setError(null);
        }
      } catch {
        if (!stop) setError("Couldn't get a code. Check your connection.");
      }
    };
    const tick = async () => {
      if (stop || done.current) return;
      if (!current || Date.now() > current.expires_at - 5000) await fresh();
      else if (!document.hidden) {
        try {
          const r = await api.linkPoll(current.code, current.secret);
          if (r.status === 'approved' && !done.current) {
            done.current = true;
            onSignedIn(store.signedInByLink(r));
            return;
          }
        } catch (e) {
          if (e instanceof ApiError && e.status === 410) current = null; // expired: next tick makes a new one
        }
      }
      if (!stop) timer = window.setTimeout(tick, POLL_MS);
    };
    void tick();
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, []);

  const url = link ? `${location.origin}/play/?link=${link.code}` : '';
  return (
    <div class="link-signin">
      {link ? (
        <>
          <QrCode text={url} label="QR code to sign in from your phone" />
          <div class="link-code">{showCode(link.code)}</div>
        </>
      ) : (
        <div class="link-code muted">{error ?? '…'}</div>
      )}
      <p class="muted small">
        On your phone, open Sudoku Crew and go to <b>Settings → Sign in another device</b>. Scan this, or type the
        code. This screen signs in by itself once you say yes.
      </p>
    </div>
  );
}

// ---------- On the signed-in phone ----------

export function LinkDeviceSheet({ code: initial }: { code?: string }) {
  const s = useStore();
  const [code, setCode] = useState<string | null>(initial ? normalise(initial) : null);
  const [typed, setTyped] = useState('');
  const [asking, setAsking] = useState<string | null>(null); // the new device's platform word
  const [step, setStep] = useState<'enter' | 'confirm' | 'done'>('enter');
  const [scanning, setScanning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // A code arrived (scanned, typed, or from a ?link= address): check it's live, then ask.
  useEffect(() => {
    if (!code || !s.token) return;
    let stop = false;
    setBusy(true);
    setError(null);
    api
      .linkLookup(s.token, code)
      .then((r) => {
        if (stop) return;
        setAsking(DEVICE_WORD[r.platform ?? ''] ?? 'device');
        setStep('confirm');
      })
      .catch((e) => {
        if (stop) return;
        setCode(null);
        setError(
          e instanceof ApiError && e.status === 404
            ? "That code isn't valid any more. Codes last 5 minutes — get a fresh one on the other device."
            : "Can't reach the server. Check your connection and try again.",
        );
      })
      .finally(() => !stop && setBusy(false));
    return () => {
      stop = true;
    };
  }, [code]);

  const approve = async () => {
    if (!code || !s.token) return;
    setBusy(true);
    setError(null);
    try {
      await api.linkApprove(s.token, code);
      setStep('done');
    } catch (e) {
      setError(
        e instanceof ApiError && e.status === 404
          ? 'That code has expired. Get a fresh one on the other device.'
          : "Couldn't sign it in. Try again.",
      );
      setStep('enter');
      setCode(null);
    } finally {
      setBusy(false);
    }
  };

  if (!s.token) {
    return (
      <Sheet title="Sign in another device">
        <p class="muted">
          This screen isn't signed in, so it can't sign in another device. Open Sudoku Crew where you are signed in
          (usually your phone's app), go to <b>Settings → Sign in another device</b>, and scan the code from there.
        </p>
      </Sheet>
    );
  }

  if (step === 'done') {
    return (
      <Sheet title="Signed in">
        <p style={{ textAlign: 'center' }}>
          <Icon name="check" size={36} />
        </p>
        <p class="muted" style={{ textAlign: 'center' }}>
          The {asking} is signed in as {s.identity?.user.display_name ?? 'you'}. It'll show in a second or two.
        </p>
        <button class="btn primary" onClick={() => store.close()}>
          Done
        </button>
      </Sheet>
    );
  }

  if (step === 'confirm' && code) {
    return (
      <Sheet title="Sign in this device?">
        <div class="link-code">{showCode(code)}</div>
        <p class="muted">
          Sign in the {asking} showing <b>{showCode(code)}</b> as <b>{s.identity?.user.display_name ?? 'you'}</b>?
          Only say yes for a device you're using yourself: it gets full use of your account.
        </p>
        {error && <div class="error">{error}</div>}
        <button class="btn primary" disabled={busy} onClick={() => void approve()}>
          {busy ? '…' : 'Yes, sign it in'}
        </button>
        <button class="btn" disabled={busy} onClick={() => store.close()}>
          Cancel
        </button>
      </Sheet>
    );
  }

  const fromTyped = normalise(typed);
  return (
    <Sheet title="Sign in another device">
      <p class="muted" style={{ marginTop: 0 }}>
        On the computer, tablet or new phone, tap <b>Sign in</b>. It shows a code. Scan it here, or type it in.
      </p>
      {canScan() &&
        (scanning ? (
          <Scanner
            onCode={(c) => {
              setScanning(false);
              setCode(c);
            }}
            onError={(msg) => {
              setScanning(false);
              setError(msg);
            }}
          />
        ) : (
          <button class="btn primary" disabled={busy} onClick={() => setScanning(true)}>
            Scan the code
          </button>
        ))}
      <form
        class="stack"
        style={{ marginTop: 12 }}
        onSubmit={(e) => {
          e.preventDefault();
          if (fromTyped) setCode(fromTyped);
        }}
      >
        <input
          class="field code"
          autoCapitalize="characters"
          autoComplete="off"
          spellcheck={false}
          maxLength={8}
          placeholder="K7P 4QM"
          value={typed}
          onInput={(e) => setTyped(e.currentTarget.value.toUpperCase())}
        />
        {error && <div class="error">{error}</div>}
        <button class="btn" type="submit" disabled={busy || !fromTyped}>
          {busy ? '…' : 'Use this code'}
        </button>
      </form>
    </Sheet>
  );
}

// ---------- Camera ----------

type Detector = { detect(src: CanvasImageSource): Promise<{ rawValue: string }[]> };

/** Live camera view that reports the first sign-in code it reads. */
function Scanner({ onCode, onError }: { onCode: (code: string) => void; onError: (msg: string) => void }) {
  const video = useRef<HTMLVideoElement>(null);

  useEffect(() => {
    let stream: MediaStream | null = null;
    let stop = false;
    let raf = 0;
    (async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
      } catch {
        onError("Couldn't use the camera. Allow camera access for Sudoku Crew, or type the code instead.");
        return;
      }
      if (stop) return stream.getTracks().forEach((t) => t.stop());
      const v = video.current!;
      v.srcObject = stream;
      await v.play().catch(() => {});

      // Chrome on Android has a built-in reader; Safari doesn't, so load one only there.
      const Native = (window as unknown as { BarcodeDetector?: new (o: { formats: string[] }) => Detector }).BarcodeDetector;
      let read: () => Promise<string | null>;
      if (Native) {
        const d = new Native({ formats: ['qr_code'] });
        read = async () => (await d.detect(v))[0]?.rawValue ?? null;
      } else {
        const jsQR = (await import('jsqr')).default;
        const canvas = document.createElement('canvas');
        const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
        read = async () => {
          if (!v.videoWidth) return null;
          const scale = Math.min(1, 640 / v.videoWidth);
          canvas.width = Math.round(v.videoWidth * scale);
          canvas.height = Math.round(v.videoHeight * scale);
          ctx.drawImage(v, 0, 0, canvas.width, canvas.height);
          const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
          return jsQR(img.data, img.width, img.height)?.data ?? null;
        };
      }
      const loop = async () => {
        if (stop) return;
        try {
          const text = await read();
          const c = text ? normalise(text) : null;
          if (c) return onCode(c);
        } catch {
          /* a frame that couldn't be read: try the next */
        }
        raf = window.setTimeout(loop, 150);
      };
      void loop();
    })();
    return () => {
      stop = true;
      clearTimeout(raf);
      stream?.getTracks().forEach((t) => t.stop());
    };
  }, []);

  return (
    <div class="link-scanner">
      <video ref={video} playsInline muted />
      <p class="muted small">Point at the code on the other screen.</p>
    </div>
  );
}
