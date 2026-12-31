// מספר וואטסאפ נפרד, רק ל"דרייבוט בוואטסאפ" (המראה). לא קשור לבוט של קבוצת מי קיבל.
import makeWASocket, { useMultiFileAuthState, fetchLatestBaileysVersion, DisconnectReason, Browsers, generateWAMessageFromContent, proto, decryptPollVote, jidNormalizedUser } from '@whiskeysockets/baileys';
import crypto from 'node:crypto';
import pino from 'pino';
import path from 'node:path';
import fs from 'node:fs';
import { DATA_DIR, Dispatchers, getSetting, setSetting, waIntl } from './db.js';
import { handlePrivate, handleButton, handleAsk, handleQuick, handleRole, handleAct, handleAx, handleList, setMirrorSender, startMirror, connectText, parseChoiceId } from './mirror.js';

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
  if (!fs.existsSync(path.join(AUTH_DIR, 'creds.json')) && !pairingPhone && !wantQr) { wa2.status = 'disconnected'; console.log('WA2 not started: no saved login (needs pairing)'); return; }
  console.log('WA2 starting');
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
        wa2.lastIn = Date.now();
        // שומר: בודק כל 2 דקות שהחיבור חי; אם לא — מתחבר מחדש
        clearInterval(wa2.watchdog);
        wa2.watchdog = setInterval(async () => {
          if (sock !== wa2.sock) return clearInterval(wa2.watchdog);
          try {
            await Promise.race([sock.fetchStatus(sock.user.id), new Promise((_, rej) => setTimeout(() => rej(new Error('ping timeout')), 20000))]);
          } catch (e) { console.log('WA2 watchdog: ping failed — reconnect', e.message); return restart(); }
          if (Date.now() - (wa2.lastIn || 0) > 45 * 60e3) { console.log('WA2 watchdog: no incoming 45m — reconnect'); wa2.lastIn = Date.now(); restart(); }
        }, 2 * 60e3);
        // הודעות חד-פעמיות (נשלחות פעם אחת בלבד)
        for (const [key, to, text] of [
          ['notice:fix_0548426432', '972548426432', '🔧 *עדכון מערכת — צוות טכני בוטיקס*\nהייתה תקלה זמנית שבגללה לא קיבלת מענה — היא תוקנה ✅\nאתה מוזמן לנסות שוב 🙏'],
        ]) {
          if (getSetting(key) === '1') continue;
          setSetting(key, '1');
          setTimeout(() => sock.sendMessage(to + '@s.whatsapp.net', { text }).then(() => console.log('notice sent', to)).catch(e => console.log('notice err', to, e.message)), 10000);
        }
        // הודעה חד-פעמית למנהל שהעדכון מוכן
        if (getSetting('notice:ask_v1') !== '1') {
          setSetting('notice:ask_v1', '1');
          setTimeout(() => sock.sendMessage('972532306885@s.whatsapp.net', { text: '✅ *העדכון מוכן*\nכשכותבים *פ ...* (למשל פ בב) הבוט שואל בכפתורים איפה לחפש:\n🤖 רק בדרייבוט · 🚕 רק בריידר · 🤖🚕 בשניהם\n\n⏹️ *עצור* — עוצר את ההפצה\n(כיבוי הבוט כאן עבר למילה *כבה*)' }).then(() => console.log('notice sent')).catch(e => console.log('notice err', e.message)), 8000);
        }
      }
      if (u.connection === 'close') {
        const code = u.lastDisconnect?.error?.output?.statusCode;
        wa2.status = 'disconnected';
        console.log('WA2 closed', code, u.lastDisconnect?.error?.message);
        if (sock !== wa2.sock) return;
        if (code === DisconnectReason.loggedOut) { fs.rmSync(AUTH_DIR, { recursive: true, force: true }); wa2.me = null; return; }
        setTimeout(() => restart(), 3000);
      }
    });
    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      wa2.lastIn = Date.now();
      for (const m of messages) {
        try {
          const jid = m.key.remoteJid || '';
          if (m.key.fromMe || !(jid.endsWith('@s.whatsapp.net') || jid.endsWith('@lid'))) continue;
          console.log('mirror in', type, jid, m.key.remoteJidAlt || '', Object.keys(m.message || {}).join(','));
          if (type !== 'notify' && Date.now() / 1000 - Number(m.messageTimestamp || 0) > 600) continue;
          const phone = await phoneOf(sock, m.key);
          const reply0 = async t => { const r = await sock.sendMessage(jid, { text: t }); if (r?.key?.id) sent.set(r.key.id, r.message); };
          // מנהל: אישור / דחייה של בקשת הצטרפות.
          // מזהים מנהל לפי המספר, או לפי זה שהלחיצה/התשובה היא על הודעת בקשה שנשלחה למנהל (כשוואטסאפ מסתיר את המספר)
          {
            const jr = joinChoice(m, textOf(m).trim());
            const ctx = m.message?.interactiveResponseMessage?.contextInfo?.stanzaId || m.message?.extendedTextMessage?.contextInfo?.stanzaId
              || m.message?.buttonsResponseMessage?.contextInfo?.stanzaId || m.message?.listResponseMessage?.contextInfo?.stanzaId || m.message?.templateButtonReplyMessage?.contextInfo?.stanzaId || m.message?.interactiveResponseMessage?.contextInfo?.stanzaId;
            const onRequest = ctx && (reqByWa.has(ctx) || !!getSetting('reqmsg:' + ctx));
            if (jr) console.log('join decision', phone || jid, jr.ok ? 'approve' : 'reject', jr.phone, 'admin:', !!(phone && isAdminPhone(phone)), 'onRequest:', !!onRequest);
            if (jr && ((phone && isAdminPhone(phone)) || onRequest)) {
              if (phone && isAdminPhone(phone)) { adminJids.add(jid); setSetting('adminjid:' + jid, '1'); }
              await decideJoin(jr.phone, jr.ok, reply0); continue;
            }
            if (jr && (adminJids.has(jid) || getSetting('adminjid:' + jid) === '1')) { await decideJoin(jr.phone, jr.ok, reply0); continue; }
          }
          // לחיצה על כפתור (interactive) או הצבעה בסקר
          const choice = buttonChoice(m) || pollChoice(sock, m);
          if (choice) {
            const dd = phone ? Dispatchers.byWa(phone) : null;
            const reply = async t => { const r = await sock.sendMessage(jid, { text: t }); if (r?.key?.id) sent.set(r.key.id, r.message); };
            console.log('mirror button', phone, JSON.stringify(choice));
            if (dd && dd.active) { if (choice.ask) await handleAsk(dd, choice.ask, reply); else if (choice.list) await handleList(dd, choice.list, reply); else if (choice.ax) await handleAx(dd, choice.ax, reply); else if (choice.act) await handleAct(dd, choice.act, reply); else if (choice.quick) await handleQuick(dd, choice.quick, reply); else if (choice.role) await handleRole(dd, choice.role, reply); else await handleButton(dd, choice.msgId, choice.idx, reply, choice.cmd, choice.rich, choice.which); }
            continue;
          }
          const text = textOf(m).trim();
          if (!text) continue;
          const d = phone ? Dispatchers.byWa(phone) : null;
          console.log('mirror msg', phone || jid, d ? d.name : 'not dispatcher', text.slice(0, 30));
          const reply = async t => { const r = await sock.sendMessage(jid, { text: t }); if (r?.key?.id) sent.set(r.key.id, r.message); };
          if (d && !d.active) continue;
          // מי שלא רשום / עוד לא מחובר ולא אושר — בקשת הצטרפות למנהל, ורק אחרי אישור נשלח קישור
          if (!d || (!d.tg_session && getSetting('approved:' + d.id) !== '1')) {
            await joinRequest(phone, m.pushName || (d && d.name) || '', reply);
            continue;
          }
          const quotedId = m.message?.extendedTextMessage?.contextInfo?.stanzaId || null;
          await handlePrivate(d, text, quotedId, reply, { key: m.key, message: m.message });
        } catch (e) { console.error('mirror', e); }
      }
    });
  } finally { starting = false; }
}

// ---- בקשות הצטרפות (אישור מנהל לפני שליחת קישור) ----
const adminList = () => (getSetting('admin_phones') || process.env.ADMIN_PHONES || '972532306885').split(/[,\s]+/).filter(Boolean).map(waIntl);
const isAdminPhone = p => adminList().includes(waIntl(p));
const reqByWa = new Map(); // הודעת הבקשה אצל המנהל -> מספר המבקש
const adminJids = new Set(); // הצ'אטים של המנהלים (גם אם מופיעים כ-LID)
const local = p => String(p).replace(/^972/, '0');

function joinChoice(m, text) {
  // כפתור
  const r = m.message?.interactiveResponseMessage?.nativeFlowResponseMessage
    || m.message?.viewOnceMessage?.message?.interactiveResponseMessage?.nativeFlowResponseMessage;
  let id = m.message?.buttonsResponseMessage?.selectedButtonId || m.message?.templateButtonReplyMessage?.selectedId
    || m.message?.listResponseMessage?.singleSelectReply?.selectedRowId;
  if (r?.paramsJson) { try { id = JSON.parse(r.paramsJson).id; } catch {} }
  const mb = String(id || '').match(/^j([ar])\|(\d+)$/);
  if (mb) return { ok: mb[1] === 'a', phone: mb[2] };
  // טקסט: "אשר 0501234567" / "דחה ..." / או "אשר" בתשובה על הודעת הבקשה
  const mt = text.match(/^(אשר|מאשר|אישור|דחה|דוחה|דחייה)\s*([+\d\s-]{9,})?$/);
  if (!mt) return null;
  const quoted = m.message?.extendedTextMessage?.contextInfo?.stanzaId;
  const ph = mt[2] ? waIntl(mt[2]) : (quoted && (reqByWa.get(quoted) || getSetting('reqmsg:' + quoted)));
  return ph ? { ok: /^(אשר|מאשר|אישור)/.test(mt[1]), phone: ph } : null;
}

async function joinRequest(phone, name, reply) {
  if (!phone) return reply('❌ לא הצלחתי לזהות את המספר שלך');
  const key = 'joinreq:' + phone;
  const prev = JSON.parse(getSetting(key) || 'null');
  if (prev?.status === 'pending' && Date.now() - prev.at < 24 * 3600 * 1000) return reply('⏳ הבקשה שלך מחכה לאישור המנהל. ברגע שיאשר — תקבל כאן קישור.');
  if (prev?.status === 'rejected' && Date.now() - prev.at < 24 * 3600 * 1000) return reply('❌ הבקשה שלך לא אושרה.');
  setSetting(key, JSON.stringify({ status: 'pending', name, at: Date.now() }));
  const d = Dispatchers.byWa(phone);
  const text = `📥 *בקשת הצטרפות — דרייבוט בוואטסאפ*\nשם: ${name || '—'}\nמספר: ${local(phone)}\n${d ? `ברשימת הסדרנים: ✅ ${d.name}` : 'ברשימת הסדרנים: ❌ לא רשום (יתווסף אם תאשר)'}\n\nלאשר? (או השב על ההודעה: *אשר* / *דחה*)`;
  for (const a of adminList()) {
    const id = await sendRaw(a, text, [{ id: `ja|${phone}`, title: '✅ אשר' }, { id: `jr|${phone}`, title: '❌ דחה' }], true);
    if (id) { reqByWa.set(id, phone); setSetting('reqmsg:' + id, phone); }
  }
  console.log('join request', phone, name);
  await reply('📨 הבקשה שלך נשלחה לאישור המנהל. ברגע שיאשר — תקבל כאן קישור להתחברות.');
}

async function decideJoin(phone, ok, replyAdmin) {
  console.log('decideJoin', phone, ok);
  const key = 'joinreq:' + phone;
  const req = JSON.parse(getSetting(key) || 'null') || { name: '' };
  setSetting(key, JSON.stringify({ ...req, status: ok ? 'approved' : 'rejected', at: Date.now() }));
  const jid = `${phone}@s.whatsapp.net`;
  if (!ok) {
    await wa2.sock?.sendMessage(jid, { text: '❌ הבקשה שלך לא אושרה.' }).catch(() => {});
    return replyAdmin(`❌ נדחה: ${local(phone)}`);
  }
  let d = Dispatchers.byWa(phone);
  if (!d) { try { Dispatchers.add(req.name || ('סדרן ' + local(phone)), phone); } catch {} d = Dispatchers.byWa(phone); }
  if (!d) return replyAdmin('❌ לא הצלחתי להוסיף את המספר');
  if (!d.active) Dispatchers.update(d.id, { active: 1 });
  setSetting('approved:' + d.id, '1');
  const sentOk = await wa2.sock?.sendMessage(jid, { text: '✅ אושרת!\n\n' + connectText(Dispatchers.byId(d.id)) }).then(() => true).catch(e => { console.log('approve send failed', e.message); return false; });
  if (!sentOk) return replyAdmin(`⚠️ אושר: ${d.name}, אבל לא הצלחתי לשלוח לו את הקישור. הקישור: ${(process.env.PUBLIC_URL || '').replace(/\/$/, '')}/c/${d.token}`);
  await replyAdmin(`✅ אושר: ${d.name} (${local(phone)}) — נשלח לו קישור`);
}

// ---- כפתורים (לא רשמי) ----
// מצב: 'buttons' — כפתורים אמיתיים (interactive), 'poll' — סקר לבחירה, 'numbers' — רק מספרים
const uiMode = () => getSetting('mirror_ui') || 'buttons';
const keep = (id, message) => { sent.set(id, message); if (sent.size > 2000) sent.delete(sent.keys().next().value); };
const polls = new Map(); // pollMsgId -> { msgId, options, secret }

function buttonChoice(m) {
  const r = m.message?.interactiveResponseMessage?.nativeFlowResponseMessage
    || m.message?.viewOnceMessage?.message?.interactiveResponseMessage?.nativeFlowResponseMessage;
  const legacy = m.message?.buttonsResponseMessage?.selectedButtonId || m.message?.templateButtonReplyMessage?.selectedId
    || m.message?.listResponseMessage?.singleSelectReply?.selectedRowId;
  let id = legacy;
  if (r?.paramsJson) { try { id = JSON.parse(r.paramsJson).id; } catch {} }
  return parseChoiceId(id);
}

function pollChoice(sock, m) {
  const pu = m.message?.pollUpdateMessage;
  if (!pu) return null;
  const p = polls.get(pu.pollCreationMessageKey?.id);
  if (!p) return null;
  const me = [sock.user?.id, sock.user?.lid].filter(Boolean).map(jidNormalizedUser);
  const voters = [m.key.remoteJid, m.key.remoteJidAlt, m.key.senderPn].filter(Boolean).map(jidNormalizedUser);
  for (const creator of me) for (const voter of voters) {
    try {
      const v = decryptPollVote(pu.vote, { pollCreatorJid: creator, pollMsgId: pu.pollCreationMessageKey.id, pollEncKey: p.secret, voterJid: voter });
      const sel = (v.selectedOptions || []).map(b => Buffer.from(b).toString('hex'));
      const idx = p.options.findIndex(o => sel.includes(crypto.createHash('sha256').update(o).digest('hex')));
      if (idx >= 0) {
        const b = p.btns?.[idx];
        return parseChoiceId(b?.id) || { msgId: p.msgId, idx, which: b?.which };
      }
      if (!sel.length) return null; // הצבעה בוטלה
    } catch {}
  }
  return null;
}

async function sendInteractive(sock, jid, text, btns, menuTitle, quoted) {
  const nf = btns.length <= 3
    ? btns.map(b => ({ name: 'quick_reply', buttonParamsJson: JSON.stringify({ display_text: b.title.slice(0, 20), id: b.id }) }))
    : [{ name: 'single_select', buttonParamsJson: JSON.stringify({ title: ('📋 ' + (menuTitle || 'כל הפעולות')).slice(0, 20), sections: [
        { title: 'תפריט', rows: btns.slice(0, 10).map(b => ({ header: '', title: b.title.slice(0, 24), description: (b.desc || (b.title.length > 24 ? b.title.slice(24) : '')).slice(0, 72), id: b.id })) },
      ] }) }];
  const content = { viewOnceMessage: { message: {
    messageContextInfo: { deviceListMetadata: {}, deviceListMetadataVersion: 2 },
    interactiveMessage: proto.Message.InteractiveMessage.create({
      body: proto.Message.InteractiveMessage.Body.create({ text }),
      footer: proto.Message.InteractiveMessage.Footer.create({ text: getSetting('mirror_brand') || 'בוטיקס | הבוט שלך' }),
      nativeFlowMessage: proto.Message.InteractiveMessage.NativeFlowMessage.create({ buttons: nf, messageParamsJson: '' }),
      ...(quoted ? { contextInfo: { stanzaId: quoted.key.id, participant: quoted.key.fromMe ? jidNormalizedUser(sock.user.id) : (quoted.key.participant || quoted.key.remoteJid), quotedMessage: quoted.message } } : {}),
    }),
  } } };
  const msg = generateWAMessageFromContent(jid, content, { userJid: sock.user.id });
  await sock.relayMessage(jid, msg.message, {
    messageId: msg.key.id,
    additionalNodes: [{ tag: 'biz', attrs: {}, content: [{ tag: 'interactive', attrs: { type: 'native_flow', v: '1' }, content: [{ tag: 'native_flow', attrs: { v: '9', name: 'mixed' } }] }] }],
  });
  keep(msg.key.id, msg.message);
  return msg.key.id;
}

async function sendRaw(phone, text, btns, alwaysText) {
  if (!wa2.sock || wa2.status !== 'open') return null;
  const jid = `${phone}@s.whatsapp.net`;
  try {
    if (uiMode() === 'buttons') {
      try { return await sendInteractive(wa2.sock, jid, text, btns); } catch (e) { console.log('interactive failed', e.message); }
    }
    const r = await wa2.sock.sendMessage(jid, { text });
    if (r?.key?.id) keep(r.key.id, r.message);
    return r?.key?.id || null;
  } catch { return null; }
}

setMirrorSender((...args) => { let t; return Promise.race([sendImpl(...args).finally(() => clearTimeout(t)), new Promise(r => { t = setTimeout(() => { console.log('wa send timeout'); r(null); }, 25000); })]); });
async function sendImpl(phone, text, btns = [], menuTitle, opt = {}) {
  if (!wa2.sock || wa2.status !== 'open') return null;
  const sock = wa2.sock;
  const jid = `${phone}@s.whatsapp.net`;
  console.log('wa out', phone, opt.edit ? 'EDIT' : opt.react ? 'REACT ' + opt.react.emoji : 'NEW', btns.length, JSON.stringify(String(text).replace(/\s+/g, ' ').slice(0, 60)));
  // ציטוט: הודעה של הסדרן ({key, message}) או הודעה שלנו (quoteId)
  let quoted = opt.quote || null;
  if (!quoted && opt.quoteId) quoted = { key: { remoteJid: jid, fromMe: true, id: opt.quoteId }, message: sent.get(opt.quoteId) || { conversation: opt.quoteText || '…' } };
  if (opt.doc) {
    try { const r = await sock.sendMessage(jid, { document: opt.doc.buffer, fileName: opt.doc.fileName, mimetype: opt.doc.mimetype, caption: text || undefined }); return r?.key?.id || null; }
    catch (e) { console.log('doc fail', e.message); return null; }
  }
  if (opt.edit) {
    try { await sock.sendMessage(jid, { text, edit: { remoteJid: jid, fromMe: true, id: opt.edit } }); return opt.edit; }
    catch (e) { console.log('edit fail', e.message); return null; }
  }
  if (opt.react) { try { await sock.sendMessage(jid, { react: { text: opt.react.emoji, key: opt.react.key } }); } catch (e) { console.log('react fail', e.message); } return null; }
  try {
    const mode = uiMode();
    if (btns.length && mode === 'buttons') {
      try { return await sendInteractive(sock, jid, text, btns, menuTitle, quoted); }
      catch (e) { console.log('interactive failed, falling back', e.message); }
    }
    const r = await sock.sendMessage(jid, { text }, quoted ? { quoted } : {});
    if (r?.key?.id) keep(r.key.id, r.message);
    if (btns.length && mode === 'poll') {
      const pb = btns.slice(0, 12);
      const options = pb.map((b, i) => `${i + 1}. ${b.title}`.slice(0, 100));
      const pr = await sock.sendMessage(jid, { poll: { name: 'בחר פעולה 👇', values: options, selectableCount: 1 } });
      if (pr?.key?.id) {
        keep(pr.key.id, pr.message);
        const secret = pr.message?.messageContextInfo?.messageSecret;
        polls.set(pr.key.id, { msgId: btns[0].msgId, options, secret, btns: pb });
        if (polls.size > 500) polls.delete(polls.keys().next().value);
      }
    }
    return r?.key?.id || null;
  } catch (e) { console.log('mirror send fail', e.message); return null; }
}
startMirror();
import('./mirror.js').then(m => m.startAutoStop());
// בדיקה חד-פעמית של כפתורי התפריט המהיר על החשבון של המנהל (מיכאל)
setTimeout(async () => {
  if (getSetting('probe:q1') === '1') return;
  setSetting('probe:q1', '1');
  const d = Dispatchers.byWa('972532306885') || Dispatchers.all().find(x => x.id === 46);
  if (!d?.tg_session) return console.log('PROBEQ no dispatcher');
  const { probeQuick } = await import('./mirror.js');
  await probeQuick(d, ['menu', 'close', 'charge', 'rmenu', 'rbill', 'rride']).catch(e => console.log('PROBEQ err', e.message));
  console.log('PROBEQ done');
}, 45000);

setTimeout(async () => {
  if (getSetting('probe:stop1') === '1') return;
  setSetting('probe:stop1', '1');
  const d = Dispatchers.byWa('972532306885') || Dispatchers.all().find(x => x.id === 46);
  if (!d?.tg_session) return;
  const m = await import('./mirror.js');
  await m.probeStop(d).catch(e => console.log('PROBES err', e.message));
  console.log('PROBES done');
}, 50000);

setTimeout(async () => {
  if (getSetting('probe:auto1') === '1') return;
  setSetting('probe:auto1', '1');
  const d = Dispatchers.byWa('972532306885') || Dispatchers.all().find(x => x.id === 46);
  if (!d?.tg_session) return;
  const m = await import('./mirror.js');
  await m.probeAutoStop(d).catch(e => console.log('PROBEA err', e.message));
  console.log('PROBEA done');
}, 55000);

// הודעה חד-פעמית לכל מי שמשתמש בבוט בוואטסאפ: מה עשינו הלילה
const NIGHT_MSG = `🌙 *מה צוות בוטיקס עשה הלילה*
━━━━━━━━━━
🚕 *הריידר עכשיו גם כאן* — הודעות מהדרייבוט 🤖 ומהריידר 🚕 באותו צ'אט
🔀 *בחירת בוט:* כתוב *דרייבוט* / *ריידר* / *שניהם*
🔎 *חיפוש חכם:* כותבים *פ ...* ובוחרים בכפתור איפה לחפש
⏹️ *עצור* — עוצר את ההפצה
⏸️ *עצירה אוטומטית:* חיפוש בלי פעילות 3 שעות נעצר לבד, עם כפתור להמשך
⚡ *כפתורים מהירים:* תפריט · סגירת חשבון · הוספת חיוב · חיובים וזיכויים
💳 *תשלום ישר מוואטסאפ* — קישור קצר לדף התשלום
✍️ אפשר גם לכתוב את שם הכפתור במקום ללחוץ
━━━━━━━━━━
נתקלת בבעיה? פשוט כתוב לנו כאן 🙏
בוטיקס | הבוט שלך 💙`;
setTimeout(async () => {
  if (getSetting('notice:night1') === '1') return;
  setSetting('notice:night1', '1');
  const { mirrorOn } = await import('./mirror.js');
  const list = Dispatchers.all().filter(d => d.active && d.tg_session && mirrorOn(d.id));
  console.log('night notice to', list.length);
  let n = 0;
  for (const d of list) {
    try {
      const sock = wa2.sock;
      if (!sock) break;
      await sock.sendMessage(waIntl(d.wa_phone) + '@s.whatsapp.net', { text: NIGHT_MSG });
      n++;
    } catch (e) { console.log('night notice err', d.id, e.message); }
    await new Promise(r => setTimeout(r, 8000 + Math.random() * 6000));
  }
  console.log('night notice sent', n, '/', list.length);
}, 70000);

// דיבאג חד-פעמי: מבנה ההודעה "הפרסום הסתיים" בדרייבוט של מיכאל
setTimeout(async () => {
  if (getSetting('probe:ended1') === '1') return;
  setSetting('probe:ended1', '1');
  try {
    const d = Dispatchers.byWa('972532306885') || Dispatchers.all().find(x => x.id === 46);
    const { mirrorConv, msgText } = await import('./tg.js');
    const c = await mirrorConv(d, 'drive');
    const msgs = await c.client.getMessages(c.bot, { limit: 40 });
    const m = msgs.find(x => /הפרסום הסתיים|איכות תחילה/.test(msgText(x)) && /\[ \]/.test(msgText(x)));
    if (!m) return console.log('ENDED none');
    const seen = new WeakSet();
    const j = JSON.stringify(m.richMessage || m.media?.richMessage || null, (k, v) => {
      if (k === 'photos' || k === 'documents' || k === 'originalArgs') return undefined;
      if (v && typeof v === 'object') { if (seen.has(v)) return undefined; seen.add(v); }
      if (v && v.type === 'Buffer') return '<buf>';
      return v;
    });
    console.log('ENDED id', m.id, 'len', j.length, 'markup', JSON.stringify((m.replyMarkup?.rows || []).map(r => r.buttons.map(b => b.text))));
    for (let i = 0; i < j.length && i < 30000; i += 3000) console.log('ENDED part', i / 3000, j.slice(i, i + 3000));
  } catch (e) { console.log('ENDED err', e.message); }
}, 40000);

// דיבאג חד-פעמי: כמה הודעות נפרדות הדרייבוט שולח בפרסום
setTimeout(async () => {
  if (getSetting('probe:list1') === '1') return;
  setSetting('probe:list1', '1');
  try {
    const d = Dispatchers.byWa('972532306885') || Dispatchers.all().find(x => x.id === 46);
    const { mirrorConv, msgText } = await import('./tg.js');
    const c = await mirrorConv(d, 'drive');
    const msgs = (await c.client.getMessages(c.bot, { limit: 60 })).filter(m => /טלפון נהג|רשימה/.test(msgText(m))).slice(0, 4);
    for (const m of msgs.reverse()) console.log('PUBC', m.id, 'reply=' + (m.replyTo?.replyToMsgId || '-'), m.out ? 'OUT' : 'IN', new Date(m.date * 1000).toISOString().slice(11, 19), m.editDate ? 'edit ' + new Date(m.editDate * 1000).toISOString().slice(11, 19) : '', JSON.stringify(msgText(m).slice(0, 1500)));
  } catch (e) { console.log('PUBC err', e.message); }
}, 40000);

// בדיקה חד-פעמית: ספירת הרשימה השחורה האחרונה ישירות מהטלגרם
setTimeout(async () => {
  if (getSetting('probe:listcount2') === '1') return;
  setSetting('probe:listcount2', '1');
  try {
    const d = Dispatchers.byWa('972532306885') || Dispatchers.all().find(x => x.id === 46);
    const { mirrorConv, msgText } = await import('./tg.js');
    const { parseList, isListChunk } = await import('./lists.js');
    const c = await mirrorConv(d, 'drive');
    const msgs = (await c.client.getMessages(c.bot, { limit: 200 })).filter(Boolean).sort((a, b) => a.id - b.id);
    // הרשימה האחרונה: רצף הודעות-רשימה אחרי ה"מכין רשימה" האחרון
    const startIdx = msgs.map(m => /מכין רשימה/.test(msgText(m))).lastIndexOf(true);
    const chunks = msgs.slice(startIdx + 1).filter(m => !m.out && isListChunk(msgText(m)));
    const l = parseList(chunks.map(m => msgText(m)));
    const ids = chunks.map(m => m.id);
    const all = chunks.map(m => msgText(m)).join('\n'); console.log('LISTCOUNT2 debt', (all.match(/החוב:/g) || []).length, 'name', (all.match(/שם:/g) || []).length, 'phone', (all.match(/טלפון/g) || []).length, 'len', all.length, 'tail', JSON.stringify(all.slice(-300)), 'after', JSON.stringify(msgs.slice(msgs.findIndex(m => m.id === ids[ids.length - 1]) + 1).map(m => (m.out ? 'OUT ' : '') + msgText(m).slice(0, 80)))); console.log('LISTCOUNT chunks', chunks.length, 'records', l.records.length, 'ids', ids[0], '..', ids[ids.length - 1], 'gaps', ids.filter((x, i) => i && x - ids[i - 1] > 1).length);
  } catch (e) { console.log('LISTCOUNT err', e.message); }
}, 40000);

// בדיקה חד-פעמית: למי מהסדרנים המחוברים יש את @boti8080_bot בטלגרם
setTimeout(async () => {
  if (getSetting('probe:boti1') === '1') return;
  setSetting('probe:boti1', '1');
  const { mirrorConv } = await import('./tg.js');
  const list = Dispatchers.all().filter(d => d.active && d.tg_session);
  const has = [], not = [];
  for (const d of list) {
    try {
      const c = await mirrorConv(d, 'drive');
      const dialogs = await c.client.getDialogs({ limit: 500 });
      const ok = dialogs.some(x => (x.entity?.username || '').toLowerCase() === 'boti8080_bot');
      (ok ? has : not).push(`${d.name}|${d.wa_phone}`);
    } catch (e) { not.push(`${d.name}|${d.wa_phone}|ERR ${e.message}`); }
    await new Promise(r => setTimeout(r, 1500));
  }
  console.log('BOTI has', has.length, JSON.stringify(has));
  console.log('BOTI not', not.length, JSON.stringify(not));
}, 45000);
