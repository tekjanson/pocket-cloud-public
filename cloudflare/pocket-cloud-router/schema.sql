CREATE TABLE IF NOT EXISTS handles (
  handle TEXT PRIMARY KEY,
  mode TEXT NOT NULL,
  tunnel_id TEXT,
  dns_record_id TEXT,
  cname_target TEXT NOT NULL,
  owner_hash TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS invites (
  id TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL UNIQUE,
  label TEXT,
  max_uses INTEGER NOT NULL DEFAULT 1,
  uses INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT,
  revoked INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  action TEXT NOT NULL,
  handle TEXT,
  detail TEXT,
  ip_hash TEXT,
  created_at TEXT NOT NULL
);
