-- Sign in a new device from one that's already signed in (Nov 2026).
-- The new device asks for a short code and shows it as a QR; a signed-in
-- phone scans it (or types it) and approves. Only the new device, holding the
-- secret, can collect the sign-in, and only once. Rows last 5 minutes.
CREATE TABLE device_links (
  code         TEXT    PRIMARY KEY,      -- 6 chars, shown to people as "K7P 4QM"
  secret_hash  TEXT    NOT NULL,         -- sha256 of the secret only the new device holds
  platform     TEXT,                     -- what the new device is, for "Sign in the computer…?"
  user_id      TEXT,                     -- set when a signed-in device approves
  created_at   INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL
);
