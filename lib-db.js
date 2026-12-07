'use strict';
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');

function open(dir) {
  fs.mkdirSync(path.join(dir, 'uploads'), { recursive: true });
  const db = new DatabaseSync(path.join(dir, 'exchange.db'));
  db.exec(`
  PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
  CREATE TABLE IF NOT EXISTS users(
    id INTEGER PRIMARY KEY, first TEXT NOT NULL, username TEXT UNIQUE NOT NULL, phone TEXT UNIQUE NOT NULL,
    pin_hash TEXT NOT NULL, pin_salt TEXT NOT NULL, town TEXT, lat REAL, lng REAL, radius INTEGER DEFAULT 10,
    address TEXT DEFAULT '', coins INTEGER DEFAULT 0, debt INTEGER DEFAULT 0, strikes INTEGER DEFAULT 0,
    blocked INTEGER DEFAULT 0, created INTEGER);
  CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, user_id INTEGER, role TEXT DEFAULT 'user', created INTEGER);
  CREATE TABLE IF NOT EXISTS wants(id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, type TEXT, text TEXT);
  CREATE TABLE IF NOT EXISTS items(
    id INTEGER PRIMARY KEY, owner_id INTEGER NOT NULL, name TEXT, spec TEXT, cat TEXT, cond TEXT, value INTEGER,
    photos TEXT, status TEXT DEFAULT 'live', created INTEGER);
  CREATE TABLE IF NOT EXISTS deals(
    id INTEGER PRIMARY KEY, code TEXT UNIQUE, req_id INTEGER, own_id INTEGER, their_item INTEGER, my_item INTEGER,
    kind TEXT, payer TEXT, pay_amount INTEGER DEFAULT 0, req_delivery TEXT, own_delivery TEXT,
    req_fee INTEGER DEFAULT 0, own_fee INTEGER DEFAULT 0, req_fee_paid INTEGER DEFAULT 0, own_fee_paid INTEGER DEFAULT 0,
    step INTEGER DEFAULT 0, status TEXT DEFAULT 'active', reason TEXT DEFAULT '',
    req_ok INTEGER DEFAULT 0, own_ok INTEGER DEFAULT 0, refund_due INTEGER DEFAULT 0, return_due INTEGER DEFAULT 0, created INTEGER);
  CREATE TABLE IF NOT EXISTS payments(
    id INTEGER PRIMARY KEY, user_id INTEGER, purpose TEXT, deal_id INTEGER, amount INTEGER, phone TEXT,
    status TEXT DEFAULT 'pending', checkout_id TEXT, receipt TEXT, created INTEGER);
  CREATE TABLE IF NOT EXISTS ledger(id INTEGER PRIMARY KEY, user_id INTEGER, ts INTEGER, type TEXT, amount INTEGER, code TEXT, note TEXT, unit TEXT DEFAULT 'EXC');
  CREATE TABLE IF NOT EXISTS notifs(id INTEGER PRIMARY KEY, user_id INTEGER, ts INTEGER, kind TEXT, title TEXT, body TEXT, link TEXT, read INTEGER DEFAULT 0);
  CREATE TABLE IF NOT EXISTS seen(user_id INTEGER, key TEXT, PRIMARY KEY(user_id,key));
  CREATE TABLE IF NOT EXISTS reports(id INTEGER PRIMARY KEY, deal_id INTEGER, reporter_id INTEGER, giver_id INTEGER, item_id INTEGER, amount INTEGER, source TEXT, paid_now INTEGER DEFAULT 0, status TEXT DEFAULT 'charged', ts INTEGER);
  CREATE TABLE IF NOT EXISTS debts(id INTEGER PRIMARY KEY, debtor_id INTEGER, creditor_id INTEGER, amount INTEGER, report_id INTEGER, code TEXT);
  CREATE INDEX IF NOT EXISTS ix_items_owner ON items(owner_id,status);
  CREATE INDEX IF NOT EXISTS ix_deals_users ON deals(req_id,own_id);
  CREATE INDEX IF NOT EXISTS ix_notifs_user ON notifs(user_id,id);
  `);
  return db;
}
function tx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try { const r = fn(); db.exec('COMMIT'); return r; }
  catch (e) { try { db.exec('ROLLBACK'); } catch (_) {} throw e; }
}
module.exports = { open, tx };
