// טלגרם: חיבור החשבונות של הסדרנים (userbot) ושיחה עם הדרייבוט
import { TelegramClient, Api } from 'teleproto';
import { StringSession } from 'teleproto/sessions';
import { Dispatchers, getSetting, setSetting } from './db.js';

// טקסט של הודעה — כולל "הודעות עשירות" (Rich) שהדרייבוט שולח
export const msgText = m => (m?.message || (() => { try { return m?.richText || ''; } catch { return ''; } })() || '');

const API_ID = Number(process.env.TG_API_ID || 0);
const API_HASH = process.env.TG_API_HASH || '';
export const BOT_USERNAME = process.env.DRIVEBOT_USERNAME || 'drivebot_qz4c6r_bot';

const sleep = ms => new Promise(r => setTimeout(r, ms));
export const human = (min = 1200, max = 2600) => sleep(min + Math.random() * (max - min));

function makeClient(session = '') {
  if (!API_ID || !API_HASH) throw new Error('חסרים TG_API_ID / TG_API_HASH');
  const c = new TelegramClient(new StringSession(session), API_ID, API_HASH, {
    connectionRetries: 5,
    deviceModel: 'Station 8080',
    systemVersion: 'Server',
    appVersion: '1.0',
    langCode: 'he',
  });
  try { c.setLogLevel('error'); } catch {}
  return c;
}

// ---------- התחברות ----------
const pendingLogins = new Map(); // dispatcherId -> { client, phone, phoneCodeHash }

function toIntl(p) {
  let d = String(p).replace(/\D/g, '');
  if (d.startsWith('0')) d = '972' + d.slice(1);
  return '+' + d;
}

// שמירת בקשת קוד פתוחה גם בדיסק — כדי שקוד שכבר נשלח יעבוד גם אחרי הפעלה מחדש של השרת
function savePending(id) {
  const p = pendingLogins.get(id);
  if (!p) return setSetting('pending:' + id, '');
  setSetting('pending:' + id, JSON.stringify({ session: p.client.session.save(), phone: p.phone, phoneCodeHash: p.phoneCodeHash, at: p.at, where: p.where }));
}
async function restorePending(id) {
  if (pendingLogins.has(id)) return pendingLogins.get(id);
  const raw = getSetting('pending:' + id);
  if (!raw) return null;
  try {
    const j = JSON.parse(raw);
    if (Date.now() - j.at > 60 * 60 * 1000) return null;
    const client = makeClient(j.session);
    await client.connect();
    const p = { client, phone: j.phone, phoneCodeHash: j.phoneCodeHash, at: j.at, where: j.where };
    pendingLogins.set(id, p);
    return p;
  } catch { return null; }
}

export const hasPendingLogin = id => {
  let p = pendingLogins.get(id);
  if (!p) { try { const j = JSON.parse(getSetting('pending:' + id) || 'null'); if (j) p = j; } catch {} }
  return !!p && Date.now() - p.at < 20 * 60 * 1000;
};

export async function loginSendCode(dispatcherId, phone) {
  const old = await restorePending(dispatcherId);
  // קוד נשלח לאותו מספר לפני פחות מ-3 דקות — לא מבקשים חדש (טלגרם חוסם אחרי כמה בקשות)
  if (old && old.phone === toIntl(phone) && Date.now() - old.at < 3 * 60 * 1000) return { where: old.where || 'app', canResend: false, reused: true };
  if (old) { try { await old.client.disconnect(); } catch {} }
  const client = makeClient();
  await client.connect();
  const intl = toIntl(phone);
  const r = await client.invoke(new Api.auth.SendCode({
    phoneNumber: intl, apiId: API_ID, apiHash: API_HASH, settings: new Api.CodeSettings({}),
  }));
  if (r.className === 'auth.SentCodeSuccess') throw new Error('נסה שוב');
  pendingLogins.set(dispatcherId, { client, phone: intl, phoneCodeHash: r.phoneCodeHash, at: Date.now(), where: codeWhere(r.type) });
  savePending(dispatcherId);
  console.log('tg sendCode', dispatcherId, intl.slice(0, 6) + '…', r.type?.className, r.nextType?.className);
  return { where: codeWhere(r.type), canResend: !!r.nextType };
}

function codeWhere(t) {
  const c = t?.className || '';
  if (c.includes('App')) return 'app';
  if (c.includes('Email')) return 'email';
  if (c.includes('Call') || c.includes('FlashCall') || c.includes('MissedCall')) return 'call';
  if (c.includes('Sms') || c.includes('FirebaseSms') || c.includes('Fragment')) return 'sms';
  if (c.includes('SetUpEmail')) return 'setup_email';
  return 'other';
}

export async function loginResend(dispatcherId) {
  const p = await restorePending(dispatcherId);
  if (!p) throw new Error('יש לבקש קוד מחדש');
  const r = await p.client.invoke(new Api.auth.ResendCode({ phoneNumber: p.phone, phoneCodeHash: p.phoneCodeHash }));
  p.phoneCodeHash = r.phoneCodeHash; p.at = Date.now();
  savePending(dispatcherId);
  console.log('tg resend', dispatcherId, r.type?.className);
  return { where: codeWhere(r.type), canResend: !!r.nextType };
}

export async function loginVerify(dispatcherId, code, password) {
  const p = await restorePending(dispatcherId);
  if (!p) throw new Error('יש לבקש קוד מחדש');
  const { client } = p;
  try {
    if (!p.codeDone) {
      try {
        await client.invoke(new Api.auth.SignIn({
          phoneNumber: p.phone, phoneCodeHash: p.phoneCodeHash, phoneCode: String(code).replace(/\D/g, ''),
        }));
        p.codeDone = true;
      } catch (e) {
        if (e.errorMessage === 'SESSION_PASSWORD_NEEDED') {
          p.codeDone = true;
          if (!password) return { needPassword: true };
        } else throw e;
      }
    }
    if (password && !(await client.isUserAuthorized())) {
      await client.signInWithPassword({ apiId: API_ID, apiHash: API_HASH }, {
        password: async () => password,
        onError: async e => { throw e; },
      });
    }
    if (!(await client.isUserAuthorized())) return { needPassword: true };
    const me = await client.getMe();
    const session = client.session.save();
    const tgBot = await detectDrivebot(client);
    Dispatchers.update(dispatcherId, {
      tg_session: session,
      tg_phone: p.phone,
      tg_name: [me.firstName, me.lastName].filter(Boolean).join(' ') + (me.username ? ` @${me.username}` : ''),
      tg_bot: tgBot,
    });
    pendingLogins.delete(dispatcherId);
    setSetting('pending:' + dispatcherId, '');
    await client.disconnect();
    dropClient(dispatcherId);
    return { ok: true, name: me.firstName };
  } catch (e) {
    const msg = e.errorMessage || e.message;
    if (msg === 'PHONE_CODE_INVALID') throw new Error('קוד שגוי');
    if (msg === 'PHONE_CODE_EXPIRED') throw new Error('הקוד פג תוקף — בקש קוד חדש');
    if (msg === 'PASSWORD_HASH_INVALID') throw new Error('סיסמה שגויה');
    throw new Error(msg);
  }
}

// ---------- התחברות בלחיצה (QR / קישור tg://login) — בלי קוד ובלי SMS ----------
const qrSessions = new Map(); // dispatcherId -> state

async function finishLogin(dispatcherId, client, phone) {
  const me = await client.getMe();
  const tgBot = await detectDrivebot(client);
  Dispatchers.update(dispatcherId, {
    tg_session: client.session.save(),
    tg_phone: phone || (me.phone ? '+' + me.phone : null),
    tg_name: [me.firstName, me.lastName].filter(Boolean).join(' ') + (me.username ? ` @${me.username}` : ''),
    tg_bot: tgBot,
  });
  await client.disconnect().catch(() => {});
  dropClient(dispatcherId);
  return me;
}

export function qrStatus(id) {
  const st = qrSessions.get(id);
  if (!st) return { status: 'none' };
  return { status: st.status, url: st.url, hint: st.hint, error: st.error, name: st.name };
}

export async function qrStart(id) {
  const cur = qrSessions.get(id);
  if (cur && ['waiting', 'need_password'].includes(cur.status) && Date.now() - cur.at < 170000) return qrStatus(id);
  if (cur) cur.abort?.abort();
  const client = makeClient();
  await client.connect();
  const ctrl = new AbortController();
  const st = { status: 'waiting', at: Date.now(), abort: ctrl, url: null };
  qrSessions.set(id, st);
  const firstUrl = new Promise(r => { st._gotUrl = r; });
  setTimeout(() => { if (st.status === 'waiting') { st.status = 'expired'; ctrl.abort(); client.disconnect().catch(() => {}); } }, 180000);
  client.signInUserWithQrCode({ apiId: API_ID, apiHash: API_HASH }, {
    qrCode: async c => { st.url = `tg://login?token=${Buffer.from(c.token).toString('base64url')}`; st._gotUrl?.(); },
    password: async hint => {
      st.status = 'need_password'; st.hint = hint || '';
      return new Promise(r => { st.pwResolve = r; });
    },
    onError: async e => {
      const m = e.errorMessage || e.message;
      if (m === 'PASSWORD_HASH_INVALID') { st.error = 'סיסמה שגויה, נסה שוב'; st.status = 'need_password'; return false; }
      st.error = m; return true;
    },
    abortSignal: ctrl.signal,
  }).then(async () => {
    const me = await finishLogin(id, client);
    st.status = 'done'; st.name = me.firstName;
    console.log('qr login ok', id);
  }).catch(e => {
    if (st.status !== 'expired') { st.status = 'error'; st.error = st.error || e.errorMessage || e.message; }
    console.log('qr login end', id, st.status, st.error || '', e?.errorMessage || e?.message || '');
    client.disconnect().catch(() => {});
  });
  await Promise.race([firstUrl, sleep(8000)]);
  return qrStatus(id);
}

export function qrPassword(id, password) {
  const st = qrSessions.get(id);
  if (!st?.pwResolve) throw new Error('אין בקשת סיסמה פתוחה');
  st.error = null; st.status = 'checking';
  const r = st.pwResolve; st.pwResolve = null; r(password);
  return { ok: true };
}

// לכל סדרן יש דרייבוט משלו (נוצר ע"י @prod_drivebot), למשל @drivebot_1p8rmx_bot.
// מחפשים אותו בצ'אטים של החשבון: בוט בשם drivebot_XXXX_bot (לא dispatch / prod), הכי עדכני.
const RE_DRIVEBOT = /^drivebot_[a-z0-9]+_bot$/i;
// בוטים שלא מתאימים לסדרן (דרייבוט Lite לנהגים) — לכל סדרן בנפרד, בזיכרון + DB
export async function detectDrivebot(client, exclude = []) {
  try {
    const dialogs = await client.getDialogs({ limit: 400 });
    const bots = dialogs.filter(x => x.entity?.bot).map(x => ({ u: x.entity.username || '', n: x.entity.firstName || '' }));
    const exact = bots.filter(b => RE_DRIVEBOT.test(b.u));
    // גיבוי: בוט ששמו "דרייבוט" / username עם drivebot (לא עדכונים / סדרן / prod)
    const loose = bots.filter(b => (/drivebot/i.test(b.u) || /^דרייבוט\s*$/.test(b.n.trim())) && !/prod_drivebot|dispatch|neto/i.test(b.u) && !/עדכונים|סדרן/.test(b.n));
    // "דרייבוט סדרן" (drivebot_dispatch_xxx) — גם הוא מפרסם נסיעות
    const disp = bots.filter(b => /^drivebot_dispatch_[a-z0-9]+_bot$/i.test(b.u));
    const ordered = [...exact, ...disp, ...loose].filter(b => !exclude.includes(b.u));
    const pick = ordered[0];
    console.log('detectDrivebot', pick ? '@' + pick.u : 'NONE', '| bots:', bots.map(b => `${b.n}@${b.u}`).join(', ').slice(0, 600));
    return pick?.u || null;
  } catch (e) { console.log('detectDrivebot err', e.message); return null; }
}

// ---------- לקוחות פעילים ----------
const clients = new Map(); // dispatcherId -> { client, bot, events: [], seq }
const riderConvs = new Map(); // dispatcherId -> שיחה עם הריידר (על אותו חיבור טלגרם)

export function dropClient(id) {
  const c = clients.get(id);
  riderConvs.delete(id);
  if (c) { clients.delete(id); c.client.disconnect().catch(() => {}); }
}

export async function logout(id) {
  const d = Dispatchers.byId(id);
  dropClient(id);
  if (d?.tg_session) {
    try {
      const c = makeClient(d.tg_session);
      await c.connect();
      await c.invoke(new Api.auth.LogOut());
      await c.disconnect();
    } catch {}
  }
  Dispatchers.update(id, { tg_session: null, tg_name: null, tg_bot: null });
}

function makeConv(client, bot) {
  const c = { client, bot, events: [], seq: 0, seen: new Set() };
  // עדכונים בזמן אמת לא תמיד מגיעים — לכן קוראים את הצ'אט ישירות (polling)
  c.watch = new Map(); // הודעות ישנות שלחצו עליהן כפתור — בודקים אם הבוט עורך אותן
  c.poll = async () => {
    const msgs = await client.getMessages(bot, { limit: 8 });
    // הבוט שולח לפעמים עשרות הודעות ברצף (רשימות) — מביאים את כל החדשות מאז הפעם הקודמת, לא רק 8 האחרונות
    if (c.maxId && msgs.length && Math.min(...msgs.map(m => m.id)) > c.maxId + 1) {
      try {
        const more = await client.getMessages(bot, { minId: c.maxId, limit: 100 });
        for (const m of more) if (m && !msgs.some(x => x.id === m.id)) msgs.push(m);
      } catch {}
    }
    for (const m of msgs) if (m && m.id > (c.maxId || 0)) c.maxId = m.id;
    const now = Date.now();
    for (const [id, until] of c.watch) if (until < now) c.watch.delete(id);
    const extra = [...c.watch.keys()].filter(id => !msgs.some(m => m.id === id));
    if (extra.length) { try { const more = await client.getMessages(bot, { ids: extra }); msgs.push(...more.filter(Boolean)); } catch {} }
    msgs.sort((a, b) => b.id - a.id);
    for (const m of msgs.reverse()) {
      if (m.out) continue;
      const key = `${m.id}:${m.editDate || m.date}:${msgText(m).length}:${(m.replyMarkup?.rows || []).length}`;
      if (c.seen.has(key)) continue;
      c.seen.add(key);
      if (c.primed) {
        c.events.push({ seq: ++c.seq, kind: 'poll', msg: m, text: msgText(m) });
        if (c.events.length > 600) c.events.shift();
      }
    }
    c.primed = true;
  };
  return c;
}

// הריידר של הסדרן — בוט שני, מאותו חשבון טלגרם
const RIDER_DEFAULT = process.env.RIDER_USERNAME || 'riderbot_il_bot';
async function getRiderConv(d) {
  const base = await getConv(d);
  let c = riderConvs.get(d.id);
  if (c && c.client === base.client && base.client.connected) return c;
  let name = getSetting('rider_bot:' + d.id);
  if (!name) {
    try {
      const dialogs = await base.client.getDialogs({ limit: 400 });
      const bots = dialogs.filter(x => x.entity?.bot).map(x => x.entity.username || '');
      name = bots.find(u => u.toLowerCase() === RIDER_DEFAULT.toLowerCase())
        || bots.find(u => /rider/i.test(u) && !/publish|update|news/i.test(u)) || RIDER_DEFAULT;
    } catch { name = RIDER_DEFAULT; }
    setSetting('rider_bot:' + d.id, name);
    console.log('rider bot', d.id, '@' + name);
  }
  const bot = await base.client.getEntity(name);
  c = makeConv(base.client, bot);
  await c.poll();
  riderConvs.set(d.id, c);
  return c;
}
const convOf = (d, which) => which === 'rider' ? getRiderConv(d) : getConv(d);

async function getConv(d) {
  let c = clients.get(d.id);
  if (c && c.client.connected) return c;
  if (c) {
    // החיבור נפל — מחברים מחדש את אותו לקוח (לא פותחים לקוח שני על אותו סשן — זה גורם לטלגרם לנתק את שניהם)
    if (!c.reconnecting) c.reconnecting = Promise.race([c.client.connect(), new Promise((_, rej) => setTimeout(() => rej(new Error('reconnect timeout')), 20000))]).finally(() => { c.reconnecting = null; });
    try { await c.reconnecting; if (c.client.connected) return c; } catch (e) { console.log('tg reconnect', d.id, e.message); }
    clients.delete(d.id); riderConvs.delete(d.id);
    try { await c.client.disconnect(); } catch {}
    try { await c.client.destroy?.(); } catch {}
  }
  if (!d.tg_session) throw new Error('הטלגרם של הסדרן לא מחובר');
  const client = makeClient(d.tg_session);
  await client.connect();
  if (!(await client.isUserAuthorized())) {
    Dispatchers.update(d.id, { tg_session: null, tg_name: null });
    throw new Error('החיבור לטלגרם של הסדרן נותק — צריך להתחבר מחדש');
  }
  let botName = d.tg_bot || await detectDrivebot(client, JSON.parse(getSetting('bad_bots:' + d.id) || '[]'));
  if (botName && botName !== d.tg_bot) { Dispatchers.update(d.id, { tg_bot: botName }); d.tg_bot = botName; }
  const bot = await client.getEntity(botName || BOT_USERNAME);
  c = makeConv(client, bot);
  await c.poll();
  clients.set(d.id, c);
  return c;
}

// ---------- שיחה עם הבוט ----------
function buttonsOf(msg) {
  const rows = msg?.replyMarkup?.rows || [];
  return rows.flatMap(r => r.buttons || []);
}

class Conversation {
  constructor(c, log) { this.c = c; this.cursor = c.seq; this.log = log; this.lastText = ''; }

  async send(text) {
    await human();
    try { await this.c.poll(); } catch {}
    this.cursor = this.c.seq;
    await this.c.client.sendMessage(this.c.bot, { message: String(text) });
    this.log?.(`→ ${text}`);
  }

  // מחכה להודעה/עריכה מהבוט שעונה על התנאי
  async waitFor(pred, label, timeout = 30000) {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      try { await this.c.poll(); } catch (e) { console.log('poll err', e.errorMessage || e.message); if (/FLOOD/.test(e.errorMessage || '')) await sleep(3000); }
      const ev = this.c.events.find(e => e.seq > this.cursor && pred(e));
      if (ev) {
        this.cursor = ev.seq;
        this.lastText = ev.text;
        this.log?.(`← ${ev.text.slice(0, 200).replace(/\n/g, ' / ')}`);
        await sleep(700);
        try { await this.c.poll(); } catch {}
        // אם הבוט ערך את ההודעה מיד אחרי — ניקח את הגרסה האחרונה
        return this.latest(ev);
      }
      await sleep(900);
    }
    const last = this.c.events[this.c.events.length - 1];
    try {
      const msgs = await this.c.client.getMessages(this.c.bot, { limit: 5 });
      console.log('DEBUG timeout', label, 'cursor', this.cursor, 'seq', this.c.seq, 'events', this.c.events.length,
        JSON.stringify(msgs.map(m => ({ id: m.id, out: m.out, date: m.date, edit: m.editDate, t: msgText(m).slice(0, 60), cls: m.richMessage?.className, rm: m.replyMarkup?.className, rows: (m.replyMarkup?.rows || []).length }))));
    } catch (e) { console.log('DEBUG timeout fetch err', e.message); }
    const err = new Error(`הבוט לא ענה בשלב: ${label}`);
    err.botText = last?.text || '';
    throw err;
  }

  async lastBotMessage() {
    const msgs = await this.c.client.getMessages(this.c.bot, { limit: 1 });
    const m = msgs[0];
    return m && !m.out ? { msg: m, text: msgText(m) } : null;
  }

  latest(ev) {
    const newer = this.c.events.filter(e => e.msg.id === ev.msg.id && e.seq >= ev.seq);
    return newer[newer.length - 1] || ev;
  }

  // כל הודעה חדשה מהבוט
  async waitAny(label, timeout) { return this.waitFor(() => true, label, timeout); }

  async click(ev, match, label) {
    await human();
    const btn = buttonsOf(ev.msg).find(b => match(b.text || ''));
    if (!btn) {
      const err = new Error(`לא נמצא כפתור: ${label}`);
      err.botText = ev.text + '\n[כפתורים: ' + buttonsOf(ev.msg).map(b => b.text).join(' | ') + ']';
      throw err;
    }
    try { await this.c.poll(); } catch {}
    this.cursor = this.c.seq;
    const data = btn.data || btn.type?.data;
    if (data) {
      try {
        await this.c.client.invoke(new Api.messages.GetBotCallbackAnswer({
          peer: this.c.bot, msgId: ev.msg.id, data,
        }));
      } catch (e) {
        // לפעמים הבוט לא מחזיר תשובה לכפתור — זה בסדר, ההמשך מגיע כהודעה/עריכה
        if (!/BOT_RESPONSE_TIMEOUT|timeout/i.test(e.errorMessage || e.message)) throw e;
      }
    } else {
      await this.c.client.sendMessage(this.c.bot, { message: btn.text });
    }
    this.log?.(`☑ ${btn.text}`);
  }
}

// אבחון: איזה חשבון מחובר והאם יש לו היסטוריה עם הדרייבוט
export async function diagnose(d) {
  const out = {};
  try {
    const c = await getConv(d);
    const me = await c.client.getMe();
    out.me = { id: String(me.id), name: [me.firstName, me.lastName].filter(Boolean).join(' '), username: me.username, phone: me.phone ? me.phone.slice(0, 5) + '…' + me.phone.slice(-3) : null };
    out.bot = { id: String(c.bot.id), username: c.bot.username, flags: Object.keys(c.bot).filter(k => c.bot[k] === true) };
    const hist = await c.client.getMessages(c.bot, { limit: 3 });
    out.history = hist.length;
    try {
      const dialogs = await c.client.getDialogs({ limit: 200 });
      out.bots = dialogs.filter(x => x.entity?.bot).map(x => `${x.entity.firstName || ''} @${x.entity.username || ''} #${x.entity.id}`).slice(0, 30);
    } catch (e) { out.dialogsErr = e.errorMessage || e.message; }
    out.lastDate = hist[0]?.date ? new Date(hist[0].date * 1000).toISOString() : null;
    try {
      const full = await c.client.invoke(new Api.users.GetFullUser({ id: c.bot }));
      out.full = Object.keys(full.fullUser).filter(k => full.fullUser[k] === true);
    } catch (e) { out.fullErr = e.errorMessage || e.message; }
  } catch (e) { out.err = e.errorMessage || e.message; }
  console.log('DIAG', d.id, d.name, JSON.stringify(out));
  return out;
}

export async function checkDispatcher(d) {
  dropClient(d.id);
  const fresh = Dispatchers.byId(d.id);
  const c = await getConv(fresh);
  const hist = await c.client.getMessages(c.bot, { limit: 1 });
  const me = await c.client.getMe();
  return { tg: [me.firstName, me.lastName].filter(Boolean).join(' '), bot: c.bot.username, history: hist.length };
}

export const hasButton = (ev, re) => buttonsOf(ev.msg).some(b => re.test(b.text || ''));
export const buttonTexts = ev => buttonsOf(ev.msg).map(b => b.text);

export async function openConversation(d, log) {
  const c = await getConv(d);
  return new Conversation(c, log);
}

// ---------- "מראה": הדרייבוט של הסדרן בתוך וואטסאפ ----------
export function buttonsOfMsg(msg) { return buttonsOf(msg); }

export async function mirrorConv(d, which) { return convOf(d, which); }

export async function mirrorSend(d, text, which) {
  const c = await convOf(d, which);
  try { await c.poll(); } catch {}
  return await c.client.sendMessage(c.bot, { message: String(text) });
}

// כפתור שפותח אפליקציה בתוך טלגרם (תשלום וכו') — מבקשים מטלגרם קישור חתום שנפתח גם בדפדפן רגיל
async function webViewUrl(c, btn, msg) {
  const cn = [btn?.className, btn?.type?.className].filter(Boolean).join(' ');
  const url = btn?.url || btn?.type?.url;
  console.log('webview check', cn, url ? String(url).slice(0, 60) : '-');
  if (!url || (!/WebView|WebApp/i.test(cn) && !/[?&]startapp=|t\.me\/.+\/.+|tgWebApp/i.test(url) && !/^https?:/i.test(url))) return null;
  if (!/WebView|WebApp/i.test(cn)) return null; // כפתור קישור רגיל
  try {
    if (/Simple/i.test(cn)) {
      const r = await c.client.invoke(new Api.messages.RequestSimpleWebView({ bot: c.bot, url, platform: 'android', fromSwitchWebview: false }));
      return r?.url || url;
    }
    const r = await c.client.invoke(new Api.messages.RequestWebView({ peer: c.bot, bot: c.bot, url, platform: 'android', fromBotMenu: false, ...(msg ? { replyTo: new Api.InputReplyToMessage({ replyToMsgId: msg.id }) } : {}) }));
    return r?.url || url;
  } catch (e) { console.log('webview', cn, e.errorMessage || e.message); return url; }
}

// לחיצה על כפתור מספר idx בהודעה msgId של הבוט
export async function mirrorClick(d, msgId, idx, which) {
  const c = await convOf(d, which);
  c.watch?.set(Number(msgId), Date.now() + 120e3);
  const [msg] = await c.client.getMessages(c.bot, { ids: [msgId] });
  if (!msg) throw new Error('ההודעה כבר לא קיימת בדרייבוט');
  const btn = buttonsOf(msg)[idx];
  if (!btn) throw new Error('אין כפתור כזה');
  console.log('mirror click', which || 'drive', btn.className, btn.type?.className, JSON.stringify(btn.text).slice(0, 40));
  const wv = await webViewUrl(c, btn, msg);
  if (wv) return { url: wv, web: true };
  if (/Buy/.test(btn.className || '')) return { alert: 'זה כפתור תשלום של טלגרם — אפשר לשלם רק מתוך אפליקציית טלגרם' };
  const data = btn.data || btn.type?.data;
  const url = btn.url || btn.type?.url;
  if (data) {
    try {
      const r = await c.client.invoke(new Api.messages.GetBotCallbackAnswer({ peer: c.bot, msgId: msg.id, data }));
      return { alert: r?.message || null, url: r?.url || null };
    } catch (e) {
      if (/BOT_RESPONSE_TIMEOUT|timeout/i.test(e.errorMessage || e.message)) return {};
      throw e;
    }
  }
  if (url) return { url };
  await c.client.sendMessage(c.bot, { message: btn.text });
  return {};
}

// ---------- כפתורים שבתוך "הודעה עשירה" (Rich) של הדרייבוט ----------
// גרסה עם הדגשות לוואטסאפ (*מודגש*)
function richToMd(rt) {
  if (rt == null) return '';
  if (typeof rt === 'string') return rt;
  if (Array.isArray(rt)) return rt.map(richToMd).join('');
  if (rt.className === 'TextButton') return '';
  if (rt.className === 'TextBold') {
    const t = richToMd(rt.text);
    const m = t.match(/^(\s*)([\s\S]*?)(\s*)$/);
    return m[2] && !/\*/.test(m[2]) ? `${m[1]}*${m[2]}*${m[3]}` : t;
  }
  if (Array.isArray(rt.texts)) return rt.texts.map(richToMd).join('');
  if (rt.text !== undefined) return richToMd(rt.text);
  return '';
}
function richToText(rt) {
  if (rt == null) return '';
  if (typeof rt === 'string') return rt;
  if (Array.isArray(rt)) return rt.map(richToText).join('');
  if (rt.className === 'TextButton') return ''; // כפתור — נאסף בנפרד
  if (Array.isArray(rt.texts)) return rt.texts.map(richToText).join('');
  if (rt.text !== undefined) return richToText(rt.text);
  return '';
}

// מחזיר: header (הטקסט של ההודעה בלי הכפתורים ובלי התיאורים שלהם), items (כל כפתור + התיאור שמתחתיו), title (כותרת תפריט הכפתורים)
export function richParts(msg) {
  const rm = msg?.richMessage || msg?.media?.richMessage;
  if (!rm?.blocks) return null;
  const seq = [];
  let title = '';
  let inQuote = false;
  const walk = (b, inDetails) => {
    if (!b) return;
    if (Array.isArray(b)) return b.forEach(x => walk(x, inDetails));
    const cn = b.className || '';
    if (/Blockquote/.test(cn)) { const q = inQuote; inQuote = true; if (Array.isArray(b.blocks)) walk(b.blocks, inDetails); else if (b.text) walk({ className: 'PageBlockParagraph', text: b.text }, inDetails); inQuote = q; return; }
    if (cn === 'PageBlockButtonRow' || Array.isArray(b.buttons)) {
      for (const btn of b.buttons || []) seq.push({ kind: 'btn', text: richToText(btn.text).trim(), type: btn.type });
      return;
    }
    if (cn === 'PageBlockDetails') {
      const t = richToText(b.title).trim();
      if (t && !title) title = t;
      walk(b.blocks, true);
      return;
    }
    if (cn === 'PageBlockDivider') { seq.push({ kind: 'sep' }); return; }
    if (b.text && typeof b.text === 'object') {
      // כפתור בתוך הטקסט (TextButton) — למשל ברשימות עם תיבות סימון
      const tbs = [];
      const findTB = rt => { if (!rt || typeof rt !== 'object') return; if (Array.isArray(rt)) return rt.forEach(findTB); if (rt.className === 'TextButton') { tbs.push(rt); return; } if (Array.isArray(rt.texts)) rt.texts.forEach(findTB); else if (rt.text && typeof rt.text === 'object') findTB(rt.text); };
      findTB(b.text);
      for (const tb of tbs) seq.push({ kind: 'btn', text: richToText(tb.text).trim(), type: tb.type });
      const t = richToText(b.text).trim();
      if (t) { let md = richToMd(b.text).trim(); if (inQuote) md = md.split('\n').map(l => '> ' + l.replace(/^[\u200e\u200f]+/, '')).join('\n'); seq.push({ kind: 'text', text: t, md, inDetails }); }
    }
    for (const k of ['blocks', 'items', 'cells', 'rows']) if (Array.isArray(b[k])) walk(b[k], inDetails);
  };
  walk(rm.blocks, false);
  const items = [], header = [];
  for (let i = 0; i < seq.length; i++) {
    const x = seq[i];
    if (x.kind === 'btn') {
      const next = seq[i + 1];
      let desc = '';
      if (next && next.kind === 'text') { desc = next.text; i++; }
      items.push({ text: x.text, desc, type: x.type });
    } else if (x.kind === 'text') header.push(x.md || x.text);
  }
  return items.length ? { header, items, title } : null;
}

export async function mirrorClickRich(d, msgId, idx, which) {
  const c = await convOf(d, which);
  c.watch?.set(Number(msgId), Date.now() + 120e3);
  const [msg] = await c.client.getMessages(c.bot, { ids: [msgId] });
  const parts = richParts(msg);
  const it = parts?.items?.[idx];
  if (!it) throw new Error('הכפתור כבר לא קיים בדרייבוט');
  console.log('mirror click rich', which || 'drive', it.type?.className, JSON.stringify(it.text).slice(0, 40));
  const wv = await webViewUrl(c, it.type, msg);
  if (wv) return { url: wv, web: true };
  const data = it.type?.data;
  const url = it.type?.url;
  if (data) {
    try {
      const r = await c.client.invoke(new Api.messages.GetBotCallbackAnswer({ peer: c.bot, msgId: msg.id, data }));
      return { alert: r?.message || null, url: r?.url || null };
    } catch (e) {
      if (/BOT_RESPONSE_TIMEOUT|timeout/i.test(e.errorMessage || e.message)) return {};
      throw e;
    }
  }
  if (url) return { url };
  // כפתור ששולח טקסט / אחר — שולחים את הטקסט שלו
  await c.client.sendMessage(c.bot, { message: it.text.replace(/^[^|]*\|\s*/, '').trim() });
  return {};
}
