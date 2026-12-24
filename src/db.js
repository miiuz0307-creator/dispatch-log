import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const DATA_DIR = process.env.DATA_DIR || path.resolve('data');
fs.mkdirSync(DATA_DIR, { recursive: true });

export const db = new Database(path.join(DATA_DIR, 'app.db'));
db.pragma('journal_mode = WAL');

db.exec(`
CREATE TABLE IF NOT EXISTS dispatchers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  wa_phone TEXT NOT NULL UNIQUE,
  tg_phone TEXT,
  tg_session TEXT,
  tg_name TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  token TEXT NOT NULL UNIQUE,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS rides (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  wa_msg_id TEXT UNIQUE,
  wa_key TEXT,
  dispatcher_id INTEGER,
  sender_phone TEXT,
  raw TEXT,
  ride_text TEXT,
  customer_phone TEXT,
  driver_phone TEXT,
  price INTEGER,
  status TEXT NOT NULL DEFAULT 'queued',
  error TEXT,
  tg_ride_no TEXT,
  charge_id TEXT,
  error_msg_id TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
`);
try { db.exec('ALTER TABLE rides ADD COLUMN batch_id TEXT'); } catch {}
try { db.exec('ALTER TABLE dispatchers ADD COLUMN tg_bot TEXT'); } catch {}
// מספרי וואטסאפ נוספים של אותו סדרן (נסיעות מהמספר הנוסף מתועדות בשם הסדרן)
db.exec('CREATE TABLE IF NOT EXISTS dispatcher_aliases (wa_phone TEXT PRIMARY KEY, dispatcher_id INTEGER NOT NULL)');
try { db.exec('ALTER TABLE rides ADD COLUMN batch_idx INTEGER'); } catch {}

export const newToken = () => crypto.randomBytes(9).toString('base64url');

export function getSetting(k, def = null) {
  const r = db.prepare('SELECT value FROM settings WHERE key=?').get(k);
  return r ? r.value : def;
}
export function setSetting(k, v) {
  db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k, v);
}

// WhatsApp phone in international form without + (972...)
export function waIntl(p) {
  let d = String(p).replace(/\D/g, '');
  if (d.startsWith('0')) d = '972' + d.slice(1);
  return d;
}

export const Dispatchers = {
  all: () => db.prepare('SELECT * FROM dispatchers ORDER BY id').all(),
  byId: id => db.prepare('SELECT * FROM dispatchers WHERE id=?').get(id),
  byToken: t => db.prepare('SELECT * FROM dispatchers WHERE token=?').get(t),
  byWa: p => {
    const a = db.prepare('SELECT dispatcher_id FROM dispatcher_aliases WHERE wa_phone=?').get(waIntl(p));
    if (a) return db.prepare('SELECT * FROM dispatchers WHERE id=?').get(a.dispatcher_id);
    return db.prepare('SELECT * FROM dispatchers WHERE wa_phone=?').get(waIntl(p));
  },
  addAlias: (id, p) => db.prepare('INSERT INTO dispatcher_aliases(wa_phone,dispatcher_id) VALUES(?,?) ON CONFLICT(wa_phone) DO UPDATE SET dispatcher_id=excluded.dispatcher_id').run(waIntl(p), id),
  removeAlias: p => db.prepare('DELETE FROM dispatcher_aliases WHERE wa_phone=?').run(waIntl(p)),
  aliases: id => db.prepare('SELECT wa_phone FROM dispatcher_aliases WHERE dispatcher_id=?').all(id).map(r => r.wa_phone),
  add: (name, wa) => db.prepare('INSERT INTO dispatchers(name,wa_phone,token) VALUES(?,?,?)').run(name.trim(), waIntl(wa), newToken()),
  update: (id, fields) => {
    const keys = Object.keys(fields);
    if (!keys.length) return;
    db.prepare(`UPDATE dispatchers SET ${keys.map(k => `${k}=@${k}`).join(',')} WHERE id=@id`).run({ ...fields, id });
  },
  remove: id => db.prepare('DELETE FROM dispatchers WHERE id=?').run(id),
};

export const Rides = {
  create: r => db.prepare(`INSERT OR IGNORE INTO rides(wa_msg_id,wa_key,dispatcher_id,sender_phone,raw,ride_text,customer_phone,driver_phone,price,status,error,batch_id,batch_idx)
    VALUES(@wa_msg_id,@wa_key,@dispatcher_id,@sender_phone,@raw,@ride_text,@customer_phone,@driver_phone,@price,@status,@error,@batch_id,@batch_idx)`).run({ batch_id: null, batch_idx: null, ...r }),
  batch: id => db.prepare('SELECT * FROM rides WHERE batch_id=? ORDER BY batch_idx').all(id),
  byWaMsg: id => db.prepare('SELECT * FROM rides WHERE wa_msg_id=?').get(id),
  byErrorMsg: id => db.prepare('SELECT * FROM rides WHERE error_msg_id=?').get(id),
  byId: id => db.prepare('SELECT * FROM rides WHERE id=?').get(id),
  update: (id, fields) => {
    const keys = Object.keys(fields);
    db.prepare(`UPDATE rides SET ${keys.map(k => `${k}=@${k}`).join(',')}, updated_at=datetime('now') WHERE id=@id`).run({ ...fields, id });
  },
  recent: (n = 200) => db.prepare(`SELECT r.*, d.name AS dispatcher_name FROM rides r LEFT JOIN dispatchers d ON d.id=r.dispatcher_id ORDER BY r.id DESC LIMIT ?`).all(n),
  // אותה נסיעה (טקסט+לקוח+נהג) שכבר תועדה או בתור ב-12 השעות האחרונות
  duplicate: (text, cust, drv) => db.prepare(`SELECT id, status FROM rides WHERE ride_text=? AND customer_phone=? AND driver_phone=?
    AND status IN ('queued','running','awaiting_price','done') AND created_at > datetime('now','-12 hours') LIMIT 1`).get(text, cust, drv),
  pendingOnStart: () => db.prepare(`SELECT * FROM rides WHERE status IN ('queued','running','awaiting_price') ORDER BY id`).all(),
};

// טעינה ראשונית של רשימת הסדרנים
export function seedDispatchers(csvPath) {
  const count = db.prepare('SELECT COUNT(*) c FROM dispatchers').get().c;
  if (count > 0 || !fs.existsSync(csvPath)) return 0;
  const lines = fs.readFileSync(csvPath, 'utf8').split(/\r?\n/).slice(1).filter(Boolean);
  let n = 0;
  const tx = db.transaction(() => {
    for (const l of lines) {
      const parts = l.split(',');
      const wa = parts[parts.length - 2];
      const name = parts.slice(1, parts.length - 2).join(',');
      try { Dispatchers.add(name, wa); n++; } catch { /* duplicate */ }
    }
  });
  tx();
  return n;
}
