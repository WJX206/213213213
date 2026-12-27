import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS verification_codes (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  email           TEXT    NOT NULL,
  code_hash       TEXT    NOT NULL,
  mode            TEXT    NOT NULL,
  expires_at      INTEGER NOT NULL,
  attempts        INTEGER NOT NULL DEFAULT 0,
  max_attempts    INTEGER NOT NULL DEFAULT 5,
  consumed_at     INTEGER,
  created_at      INTEGER NOT NULL,
  request_ip      TEXT,
  mail_message_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_vc_email_created ON verification_codes(email, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_vc_email_active  ON verification_codes(email, consumed_at, expires_at);

CREATE TABLE IF NOT EXISTS email_challenges (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  email              TEXT    NOT NULL,
  challenge_hash     TEXT    NOT NULL,
  confirm_token      TEXT    NOT NULL,
  status             TEXT    NOT NULL DEFAULT 'pending',
  expires_at         INTEGER NOT NULL,
  confirmed_at       INTEGER,
  confirm_expires_at INTEGER,
  reply_message_id   TEXT,
  created_at         INTEGER NOT NULL,
  request_ip         TEXT
);
CREATE INDEX IF NOT EXISTS idx_ch_email_status ON email_challenges(email, status, expires_at);

CREATE TABLE IF NOT EXISTS send_events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  email      TEXT    NOT NULL,
  ip         TEXT,
  kind       TEXT    NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_se_email_time ON send_events(email, created_at);
CREATE INDEX IF NOT EXISTS idx_se_ip_time    ON send_events(ip, created_at);

CREATE TABLE IF NOT EXISTS processed_replies (
  message_id TEXT PRIMARY KEY,
  from_email TEXT,
  matched    INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS mail_logs (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  email               TEXT    NOT NULL,
  template            TEXT    NOT NULL,
  status              TEXT    NOT NULL,
  provider_message_id TEXT,
  error               TEXT,
  created_at          INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS verified_audit (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  email       TEXT    NOT NULL,
  verified_at INTEGER NOT NULL,
  request_ip  TEXT
);
CREATE INDEX IF NOT EXISTS idx_va_email ON verified_audit(email, verified_at DESC);

CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT
);
`;

export function openDatabase(dbPath) {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);
  return db;
}

export function withTransaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore rollback failure
    }
    throw err;
  }
}
