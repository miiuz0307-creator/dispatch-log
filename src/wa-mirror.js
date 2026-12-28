// מספר וואטסאפ נפרד, רק ל"דרייבוט בוואטסאפ" (המראה). לא קשור לבוט של קבוצת מי קיבל.
import makeWASocket, { useMultiFileAuthState, fetchLatestBaileysVersion, DisconnectReason, Browsers } from '@whiskeysockets/baileys';
import pino from 'pino';
import path from 'node:path';
import fs from 'node:fs';
import { DATA_DIR, Dispatchers } from './db.js';
import { handlePrivate, setMirrorSender, startMirror } from './mirror.js';

const AUTH_DIR = path.join(DATA_DIR, 'wa2-auth');
export const wa2 = { sock: null, status: 'disconnected', qr: null, pairingCode: null, me: null };
let pairingPhone = null;
let wantQr = false;
let starting = false;
const sent = new Map();

export function requestPairing2(phone) {
  let d = String(phone).replace(/\D/g, '');
  if (d.startsWith('0')) d = '972' + d.slice(1);
  pairingPhone = d; wa2.pairingCode = null;
  return restart();
}
// חיבור בסריקת ברקוד (QR) במקום קוד
export function requestQr2() { pairingPhone = null; wantQr = true; wa2.pairingCode = null; return restart(); }

export async function logoutWa2() {
  try { await wa2.sock?.logout(); } catch {}
  fs.rmSync(AUTH_DIR, { recursive: true, force: true });
  wa2.status = 'disconnected'; wa2.me = null;
  return restart();
}
async function restart() { try { wa2.sock?.end(undefined); } catch {} wa2.sock = null; return startWa2(); }

const textOf = m => { const x = m.message || {}; return x.conversation || x.extendedTextMessage?.text || ''; };

async function phoneOf(sock, key) {
  const c = [key.remoteJidAlt, key.senderPn, key.remoteJid].filter(Boolean);
  for (const j of c) if (j.endsWith('@s.whatsapp.net')) return j.split('@')[0].split(':')[0];
  const lid = c.find(j => j.endsWith('@lid'));
  if (lid) { try { const pn = await sock.signalRepository?.lidMapping?.getPNForLID(lid); if (pn) return pn.split('@')[0].split(':')[0]; } catch {} }
  return null;
}

export async function startWa2() {
  if (starting) return;
  // לא מתחילים עד שמבקשים לחבר מספר (אין חיבור שמור)
  if (!fs.existsSync(path.join(AUTH_DIR, 'creds.json')) && !pairingPhone && !wantQr) { wa2.status = 'disconnected'; return; }
  starting = true;
  try {
    fs.mkdirSync(AUTH_DIR, { recursive: true });
    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    const { version } = await fetchLatestBaileysVersion().catch(() => ({ version: undefined }));
    const sock = makeWASocket({
      version, auth: state, logger: pino({ level: 'silent' }),
      browser: Browsers.ubuntu('Chrome'), markOnlineOnConnect: false, syncFullHistory: false,
      shouldIgnoreJid: jid => !!jid && (jid.endsWith('@g.us') || jid.endsWith('@broadcast') || jid.endsWith('@newsletter')),
      getMessage: async key => sent.get(key.id),
    });
    wa2.sock = sock; wa2.status = 'connecting';
    sock.ev.on('creds.update', saveCreds);
    sock.ev.on('connection.update', async u => {
      if (u.qr) {
        wa2.qr = u.qr; wa2.status = 'qr';
        if (pairingPhone && !state.creds.registered && !wa2.pairingCode) {
          try { wa2.pairingCode = await sock.requestPairingCode(pairingPhone); } catch (e) { console.log('wa2 pairing', e.message); }
        }
      }
      if (u.connection === 'open') {
        wa2.status = 'open'; wa2.qr = null; wa2.pairingCode = null; pairingPhone = null; wantQr = false;
        wa2.me = sock.user?.id?.split(':')[0];
        console.log('WA2 (mirror) connected', wa2.me);
      }
      if (u.connection === 'close') {
        const code = u.lastDisconnect?.error?.output?.statusCode;
        wa2.status = 'disconnected';
        if (sock !== wa2.sock) return;
        if (code === DisconnectReason.loggedOut) { fs.rmSync(AUTH_DIR, { recursive: true, force: true }); wa2.me = null; return; }
        setTimeout(() => restart(), 3000);
      }
    });
    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      for (const m of messages) {
        try {
          const jid = m.key.remoteJid || '';
          if (m.key.fromMe || !(jid.endsWith('@s.whatsapp.net') || jid.endsWith('@lid'))) continue;
          if (type !== 'notify' && Date.now() / 1000 - Number(m.messageTimestamp || 0) > 600) continue;
          const text = textOf(m).trim();
          if (!text) continue;
          const phone = await phoneOf(sock, m.key);
          const d = phone ? Dispatchers.byWa(phone) : null;
          console.log('mirror msg', phone || jid, d ? d.name : 'not dispatcher', text.slice(0, 30));
          const reply = async t => { const r = await sock.sendMessage(jid, { text: t }); if (r?.key?.id) sent.set(r.key.id, r.message); };
          if (!d) { await reply('❌ המספר שלך לא רשום כסדרן בתחנה'); continue; }
          if (!d.active) continue;
          const quotedId = m.message?.extendedTextMessage?.contextInfo?.stanzaId || null;
          await handlePrivate(d, text, quotedId, reply);
        } catch (e) { console.error('mirror', e); }
      }
    });
  } finally { starting = false; }
}

setMirrorSender(async (phone, text) => {
  if (!wa2.sock || wa2.status !== 'open') return null;
  try {
    const r = await wa2.sock.sendMessage(`${phone}@s.whatsapp.net`, { text });
    if (r?.key?.id) { sent.set(r.key.id, r.message); if (sent.size > 2000) sent.delete(sent.keys().next().value); }
    return r?.key?.id || null;
  } catch (e) { console.log('mirror send fail', e.message); return null; }
});
startMirror();
