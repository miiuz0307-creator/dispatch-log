// וואטסאפ: הבוט שיושב בקבוצת "מי קיבל"
import makeWASocket, { useMultiFileAuthState, fetchLatestBaileysVersion, fetchLatestWaWebVersion, DisconnectReason, Browsers } from '@whiskeysockets/baileys';
import pino from 'pino';
import path from 'node:path';
import fs from 'node:fs';
import { DATA_DIR, Dispatchers, Rides, getSetting, setSetting } from './db.js';
import { parseRide, splitRides } from './parse.js';
import { enqueue, handleReply, setNotifier } from './flow.js';
import { waIntl } from './db.js';
const adminPhones = () => (getSetting('admin_phones') || process.env.ADMIN_PHONES || '972532306885').split(/[,\s]+/).filter(Boolean).map(waIntl);

const AUTH_DIR = path.join(DATA_DIR, 'wa-auth');
const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/$/, '');

// מטמון פשוט לניסיונות חוזרים + הודעות שהבוט שלח (כדי לשלוח שוב כשמבקשים)
const retryMap = new Map();
const retryCache = { get: k => retryMap.get(k), set: (k, v) => { retryMap.set(k, v); if (retryMap.size > 5000) retryMap.delete(retryMap.keys().next().value); }, del: k => retryMap.delete(k), flushAll: () => retryMap.clear() };
const sentStore = new Map();

export const wa = { sock: null, status: 'disconnected', qr: null, pairingCode: null, me: null };
let pairingPhone = null;
let starting = false;

export function requestPairing(phone) {
  let d = String(phone).replace(/\D/g, '');
  if (d.startsWith('0')) d = '972' + d.slice(1);
  pairingPhone = d;
  wa.pairingCode = null;
  return restart();
}

export async function logoutWa() {
  try { await wa.sock?.logout(); } catch {}
  fs.rmSync(AUTH_DIR, { recursive: true, force: true });
  wa.status = 'disconnected'; wa.me = null;
  return restart();
}

async function restart() {
  try { wa.sock?.end(undefined); } catch {}
  wa.sock = null;
  return startWa();
}

export async function startWa() {
  if (starting) return;
  starting = true;
  try {
    fs.mkdirSync(AUTH_DIR, { recursive: true });
    // ניקוי חד-פעמי של מפתחות הצפנה פגומים (Bad MAC) — נשמר creds.json, החיבור לא מתנתק
    if (!getSetting('wa_sess_reset_2')) {
      let n = 0;
      for (const f of fs.readdirSync(AUTH_DIR)) {
        if (/^(session-|sender-key-|sender-key-memory-)/.test(f)) { fs.rmSync(path.join(AUTH_DIR, f), { force: true }); n++; }
      }
      setSetting('wa_sess_reset_2', '1');
      console.log('wa sessions reset', n);
    }
    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    // live WhatsApp Web version first – WhatsApp rejects old versions with 405
    const web = await fetchLatestWaWebVersion({}).catch(() => null);
    const { version } = web?.isLatest ? web : await fetchLatestBaileysVersion().catch(() => ({ version: undefined }));
    const sock = makeWASocket({
      version, auth: state, logger: pino({ level: 'silent' }),
      browser: Browsers.ubuntu('Chrome'), markOnlineOnConnect: false, syncFullHistory: false,
      // ניסיונות חוזרים לפענוח הודעות שנכשלו (מונע הודעות "אבודות")
      msgRetryCounterCache: retryCache,
      // הבוט נמצא בהרבה קבוצות — מתעלמים מכל קבוצה חוץ מ"מי קיבל" (וואטסאפ מקבל אישור מיד, בלי פענוח).
      // אחרת עומס ההודעות הישנות מהקבוצות האחרות תוקע את קבלת ההודעות החיות
      shouldIgnoreJid: jid => {
        const g = getSetting('group_jid');
        if (!g || !jid) return false;
        return jid !== g && (jid.endsWith('@g.us') || jid.endsWith('@broadcast') || jid.endsWith('@newsletter'));
      },
      getMessage: async key => sentStore.get(key.id),
    });
    wa.sock = sock;
    wa.status = 'connecting';
    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async u => {
      if (u.qr) {
        wa.qr = u.qr; wa.status = 'qr';
        if (pairingPhone && !state.creds.registered && !wa.pairingCode) {
          try { wa.pairingCode = await sock.requestPairingCode(pairingPhone); } catch (e) { console.error('pairing', e.message); }
        }
      }
      if (u.connection === 'open') {
        wa.status = 'open'; wa.qr = null; wa.pairingCode = null; pairingPhone = null;
        wa.me = sock.user?.id?.split(':')[0];
        console.log('WA connected', wa.me);
        wa.lastEvent = Date.now();
        clearInterval(wa.watchdog);
        wa.watchdog = setInterval(async () => {
          if (sock !== wa.sock) return clearInterval(wa.watchdog);
          const gj = getSetting('group_jid');
          try {
            await Promise.race([
              gj ? sock.groupMetadata(gj) : sock.fetchStatus?.(sock.user.id),
              new Promise((_, rej) => setTimeout(() => rej(new Error('ping timeout')), 20000)),
            ]);
            // החיבור עונה, אבל אם 20 דקות לא הגיעה אף הודעה חיה — מחדשים ליתר ביטחון
            if (Date.now() - (wa.lastEvent || 0) > 6 * 60 * 1000) { console.log('watchdog: no events 6m — reconnect'); wa.lastEvent = Date.now(); restart(); }
          } catch (e) { console.log('watchdog: ping failed — reconnect', e.message); restart(); }
        }, 2 * 60 * 1000);
        const gj = getSetting('group_jid');
        if (gj) sock.groupMetadata(gj).then(md => {
          const meP = md.participants.find(p => [p.id, p.phoneNumber, p.jid].some(x => String(x || '').startsWith(wa.me)));
          wa.isAdmin = !!meP?.admin;
          console.log('group', md.subject, 'bot admin:', wa.isAdmin);
          return promoteAdmins(sock, gj, md);
        }).catch(e => console.log('groupMetadata err', e.message));
      }
      if (u.connection === 'close') {
        const code = u.lastDisconnect?.error?.output?.statusCode;
        wa.status = 'disconnected';
        if (sock !== wa.sock) return;
        if (code === DisconnectReason.loggedOut) {
          fs.rmSync(AUTH_DIR, { recursive: true, force: true });
          wa.me = null;
        }
        setTimeout(() => restart(), code === DisconnectReason.loggedOut ? 1000 : 3000);
      }
    });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      const gjNow = getSetting('group_jid');
      const mine = messages.filter(x => x.key.remoteJid === gjNow);
      if (mine.length) console.log('upsert ours', type, mine.length, mine.map(x => `${x.messageStubType || (x.message ? Object.keys(x.message)[0] : 'none')}@${Math.round(Date.now() / 1000 - Number(x.messageTimestamp || 0))}s`).join(' '));
      console.log('upsert', type, messages.length, messages.map(x => `${(x.key.remoteJid || '').slice(-12)}:${x.messageStubType || (x.message ? Object.keys(x.message)[0] : 'none')}`).join(' ').slice(0, 300));
      // גם 'append' (הודעות שהגיעו באיחור / אחרי פענוח חוזר) — אם הן מה-10 דקות האחרונות
      const fresh = x => type === 'notify' || (Date.now() / 1000 - Number(x.messageTimestamp || 0) < 3 * 3600);
      wa.lastEvent = Date.now();
      for (const m of messages.filter(fresh)) {
        try { await onMessage(sock, m); } catch (e) { console.error('onMessage', e); }
      }
    });
  } finally {
    starting = false;
  }
}

function textOf(m) {
  const msg = m.message || {};
  return msg.conversation || msg.extendedTextMessage?.text || msg.imageMessage?.caption || '';
}

async function senderPhone(sock, key) {
  const cands = [key.participantPn, key.participantAlt, key.participant].filter(Boolean);
  for (const j of cands) if (j.endsWith('@s.whatsapp.net')) return j.split('@')[0].split(':')[0];
  const lid = cands.find(j => j.endsWith('@lid'));
  if (lid) {
    try {
      const pn = await sock.signalRepository?.lidMapping?.getPNForLID(lid);
      if (pn) return pn.split('@')[0].split(':')[0];
    } catch {}
    // גיבוי: רשימת המשתתפים בקבוצה כוללת את המספר של כל LID
    try {
      let md = await groupMeta(sock, key.remoteJid);
      let p = md?.participants.find(x => x.id === lid || x.lid === lid);
      if (!p) { md = await groupMeta(sock, key.remoteJid, true); p = md?.participants.find(x => x.id === lid || x.lid === lid); }
      const pn = p?.phoneNumber || p?.jid || (p?.id?.endsWith('@s.whatsapp.net') ? p.id : null);
      if (pn) return pn.split('@')[0].split(':')[0];
    } catch {}
  }
  return null;
}

// מטמון קצר של פרטי הקבוצה
let metaCache = { at: 0, jid: null, md: null };
async function groupMeta(sock, jid, force = false) {
  if (!force && metaCache.jid === jid && Date.now() - metaCache.at < 5 * 60 * 1000) return metaCache.md;
  const md = await sock.groupMetadata(jid);
  metaCache = { at: Date.now(), jid, md };
  return md;
}

// חיפוש סדרן לפי מספר (בלי הוספה אוטומטית)
function ensureDispatcher(phone, pushName) {
  let d = Dispatchers.byWa(phone);
  if (d) return d;
  console.log('not a dispatcher', phone, pushName || '');
  return null;
}

// מספרי המנהל (ADMIN_PHONES) מקבלים ניהול בקבוצת "מי קיבל"
export async function promoteAdmins(sock, gj, md) {
  if (!wa.isAdmin) return;
  md = md || await sock.groupMetadata(gj);
  for (const ph of adminPhones()) {
    const p = await (async () => {
      for (const x of md.participants) {
        const ids = [x.id, x.phoneNumber, x.jid].filter(Boolean);
        if (ids.some(j => j.split('@')[0].split(':')[0] === ph)) return x;
        const lid = ids.find(j => j.endsWith('@lid'));
        if (lid) { try { const pn = await sock.signalRepository?.lidMapping?.getPNForLID(lid); if (pn && pn.split('@')[0].split(':')[0] === ph) return x; } catch {} }
      }
      return null;
    })();
    if (!p) { console.log('promote: not in group', ph); continue; }
    if (p.admin) { console.log('promote: already admin', ph); continue; }
    try { await sock.groupParticipantsUpdate(gj, [p.id], 'promote'); console.log('promote: done', ph); }
    catch (e) { console.log('promote failed', ph, e.message); }
  }
}

async function privatePhone(sock, key) {
  const cands = [key.remoteJidAlt, key.senderPn, key.remoteJid].filter(Boolean);
  for (const j of cands) if (j.endsWith('@s.whatsapp.net')) return j.split('@')[0].split(':')[0];
  const lid = cands.find(j => j.endsWith('@lid'));
  if (lid) { try { const pn = await sock.signalRepository?.lidMapping?.getPNForLID(lid); if (pn) return pn.split('@')[0].split(':')[0]; } catch {} }
  return null;
}

async function onMessage(sock, m) {
  const groupJid = getSetting('group_jid');
  if (!groupJid || m.key.remoteJid !== groupJid || m.key.fromMe) return;
  const text = textOf(m).trim();
  if (!text) { if (m.messageStubType || !m.message) console.log('group msg without content (decrypt?)', m.key.id, m.messageStubType || ''); return; }
  // הודעה שכבר טופלה (למשל הגיעה שוב אחרי חיבור מחדש) — מדלגים בשקט
  if (Rides.byWaMsg(m.key.id) || Rides.byWaMsg(m.key.id + '#1')) return;
  const ageSec = Date.now() / 1000 - Number(m.messageTimestamp || 0);
  const phone = await senderPhone(sock, m.key);
  console.log('group msg', m.key.id, phone || 'unresolved', text.split('\n')[0].slice(0, 40));

  // ריפליי על נסיעה קיימת (תיקון מחיר / שוב)
  const quotedId = m.message?.extendedTextMessage?.contextInfo?.stanzaId;
  if (quotedId) {
    const ride = Rides.byErrorMsg(quotedId) || Rides.byWaMsg(quotedId);
    if (ride && /לחייב|^\s*שוב\s*$/.test(text)) {
      if (ageSec > 600) return; // תשובה ישנה שהגיעה באיחור — לא מפעילים
      if (handleReply(ride, text)) await react(m.key, '👍');
      return;
    }
  }

  const parts = splitRides(text);
  if (parts.length > 1) return onBatch(sock, m, phone, parts);

  const p = parseRide(text);
  if (p.error === 'no_phones') return; // שיחה רגילה — מתעלמים

  if (!phone) console.log('sender unresolved', JSON.stringify(m.key));
  const d = phone ? ensureDispatcher(phone, m.pushName) : null;
  const base = { wa_msg_id: m.key.id, wa_key: JSON.stringify(m.key), sender_phone: phone, raw: text,
    ride_text: p.rideText, customer_phone: p.customerPhone, driver_phone: p.driverPhone, price: null };

  const fail = async (error, reply) => {
    console.log('rejected', error, phone || '?', JSON.stringify(text.slice(0, 160)));
    Rides.create({ ...base, dispatcher_id: d?.id || null, status: 'rejected', error });
    await react(m.key, '❌');
    await sendText(reply, m);
  };

  if (!d) return fail('לא סדרן', '❌ המספר שלך לא רשום כסדרן במערכת');
  if (!d.active) return fail('סדרן חסום', '❌ אין לך הרשאה לתעד נסיעות');
  if (p.error === 'missing_phone') return fail('חסר טלפון', '❌ חסר טלפון: צריך טלפון לקוח ובסוף טלפון נהג');
  if (p.error === 'missing_text') return fail('חסר טקסט', '❌ חסר טקסט הנסיעה');
  if (!d.tg_session) {
    await fail('טלגרם לא מחובר', '❌ הטלגרם שלך עוד לא מחובר למערכת. שלחתי לך קישור בפרטי');
    if (PUBLIC_URL) await sock.sendMessage(`${d.wa_phone}@s.whatsapp.net`, { text: `שלום ${d.name},\nלחיבור הטלגרם שלך לתיעוד נסיעות:\n${PUBLIC_URL}/c/${d.token}` }).catch(() => {});
    return;
  }

  if (Rides.duplicate(p.rideText, p.customerPhone, p.driverPhone)) return fail('כפול', '⚠️ הנסיעה הזאת כבר תועדה (או בתור) — לא מתעד פעמיים');
  const r = Rides.create({ ...base, dispatcher_id: d.id, status: 'queued', error: null });
  if (r.changes) enqueue(r.lastInsertRowid);
}

const MAX_BATCH = Number(process.env.MAX_BATCH || 150);

// רשימה של כמה נסיעות בהודעה אחת — רצות אחת אחרי השנייה
async function onBatch(sock, m, phone, parts) {
  const d = phone ? ensureDispatcher(phone, m.pushName) : null;
  if (!d) { await react(m.key, '❌'); return sendText('❌ המספר שלך לא רשום כסדרן במערכת', m); }
  if (!d.active) { await react(m.key, '❌'); return sendText('❌ אין לך הרשאה לתעד נסיעות', m); }
  if (!d.tg_session) {
    await react(m.key, '❌');
    await sendText('❌ הטלגרם שלך עוד לא מחובר למערכת. שלחתי לך קישור בפרטי', m);
    if (PUBLIC_URL) await sock.sendMessage(`${d.wa_phone}@s.whatsapp.net`, { text: `שלום ${d.name},\nלחיבור הטלגרם שלך לתיעוד נסיעות:\n${PUBLIC_URL}/c/${d.token}` }).catch(() => {});
    return;
  }
  if (parts.length > MAX_BATCH) { await react(m.key, '❌'); return sendText(`❌ יותר מדי נסיעות בהודעה אחת (${parts.length}). מקסימום ${MAX_BATCH}.`, m); }

  const bad = [];
  const ids = [];
  parts.forEach((raw, i) => {
    const p = parseRide(raw);
    const row = { wa_msg_id: `${m.key.id}#${i + 1}`, wa_key: JSON.stringify(m.key), sender_phone: phone, raw,
      ride_text: p.rideText, customer_phone: p.customerPhone, driver_phone: p.driverPhone, price: null,
      dispatcher_id: d.id, batch_id: m.key.id, batch_idx: i + 1 };
    if (!p.error && Rides.duplicate(p.rideText, p.customerPhone, p.driverPhone)) p.error = 'duplicate';
    if (p.error) {
      const why = { missing_phone: 'חסר טלפון', missing_text: 'חסר טקסט', no_phones: 'אין טלפונים', duplicate: 'כבר תועדה' }[p.error] || p.error;
      Rides.create({ ...row, status: 'rejected', error: why });
      bad.push(`${i + 1}. ${(p.rideText || raw).split('\n')[0].slice(0, 40)} — ${why}`);
    } else {
      const r = Rides.create({ ...row, status: 'queued', error: null });
      if (r.changes) ids.push(r.lastInsertRowid);
    }
  });
  await react(m.key, '⏳');
  const mins = Math.max(1, Math.round(ids.length * 25 / 60));
  await sendText(`📋 התקבלו ${parts.length} נסיעות. מתעד ${ids.length} אחת אחרי השנייה (בערך ${mins} דק׳).` +
    (bad.length ? `\n\n⚠️ לא ייכנסו:\n${bad.join('\n')}` : ''), m);
  ids.forEach(id => enqueue(id));
}

async function react(key, emoji) {
  try { await wa.sock?.sendMessage(key.remoteJid, { react: { text: emoji, key } }); } catch {}
}

async function sendText(text, quotedMsg) {
  const jid = getSetting('group_jid');
  try {
    const sent = await wa.sock?.sendMessage(jid, { text }, quotedMsg ? { quoted: quotedMsg } : {});
    if (sent?.key?.id) { sentStore.set(sent.key.id, sent.message); if (sentStore.size > 2000) sentStore.delete(sentStore.keys().next().value); }
    return sent?.key?.id || null;
  } catch { return null; }
}

// מחיקת הודעה מהקבוצה (לכולם). הבוט חייב להיות מנהל בקבוצה כדי למחוק הודעות של אחרים
async function removeMsg(key) {
  try { await wa.sock?.sendMessage(key.remoteJid, { delete: key }); return true; }
  catch (e) { console.log('delete failed', e.message); return false; }
}


setNotifier({
  dm: async (d, text) => { try { await wa.sock?.sendMessage(`${d.wa_phone}@s.whatsapp.net`, { text }); } catch {} },
  remove: async ride => {
    if (getSetting('delete_on_done', '1') !== '1') return;
    const key = JSON.parse(ride.wa_key);
    await removeMsg(key);
    // גם הודעת השגיאה/בקשת המחיר שהבוט שלח על הנסיעה הזאת
    if (ride.error_msg_id) await removeMsg({ remoteJid: key.remoteJid, id: ride.error_msg_id, fromMe: true });
  },
  react: (ride, emoji) => react(JSON.parse(ride.wa_key), emoji),
  reply: (ride, text) => {
    const key = JSON.parse(ride.wa_key);
    return sendText(text, { key, message: { conversation: ride.raw } });
  },
});

export async function listGroups() {
  if (!wa.sock || wa.status !== 'open') return [];
  const g = await wa.sock.groupFetchAllParticipating();
  return Object.values(g).map(x => ({ id: x.id, name: x.subject, size: x.participants?.length || 0 }))
    .sort((a, b) => a.name.localeCompare(b.name, 'he'));
}
