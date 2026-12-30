// "מראה": הדרייבוט של כל סדרן — בצ'אט פרטי בוואטסאפ עם הבוט.
// הודעות הדרייבוט מגיעות לוואטסאפ (עם כפתורים ממוספרים), ומה שהסדרן כותב/בוחר עובר לדרייבוט מהחשבון שלו.
import { Dispatchers, getSetting, setSetting } from './db.js';
import { mirrorConv, mirrorSend, mirrorClick, mirrorClickRich, richParts, buttonsOfMsg, msgText } from './tg.js';
import { busyDispatchers } from './flow.js';
import { shorten } from './short.js';
import { isListChunk, parseList, listXlsx, listPreview } from './lists.js';

let sendWa = async () => null; // (phone, text) => waMsgId
export function setMirrorSender(fn) { sendWa = fn; }

const state = new Map(); // dispatcherId -> { seq, lastMenu: {msgId, n}, byWa: Map(waId -> msgId), lastText: Map(msgId -> text), active }
const st = id => {
  if (!state.has(id)) state.set(id, { seq: null, lastMenu: null, byWa: new Map(), lastText: new Map(), lastActive: 0 });
  return state.get(id);
};

// מגע של אדם (הודעה / כפתור מהסדרן) — נשמר גם אחרי הפעלה מחדש
function touch(d) {
  const s = st(d.id);
  s.lastActive = Date.now();
  if (!s.savedHuman || Date.now() - s.savedHuman > 60e3) { s.savedHuman = Date.now(); setSetting('human:' + d.id, String(Date.now())); }
}
const lastHuman = id => Math.max(st(id).lastActive || 0, Number(getSetting('human:' + id) || 0));
// חיפוש פעיל ("פ ...") — נשמר כדי לעצור אוטומטית אחרי 3 שעות בלי מגע אדם
const getSearch = id => { try { return JSON.parse(getSetting('search:' + id) || 'null'); } catch { return null; } };
const setSearch = (id, v) => setSetting('search:' + id, v ? JSON.stringify(v) : '');

export const mirrorOn = id => getSetting('mirror:' + id) === '1';
// הריידר — פועל כברירת מחדל לכל מי שהמראה פועלת אצלו
export const riderOn = id => getSetting('rider_off:' + id) !== '1';
// לאיזה בוט נשלח טקסט חופשי שהסדרן כותב
// ברירת מחדל: לשני הבוטים (כמו "פ בב" — פנוי בשניהם)
const targetOf = id => { const t = getSetting('mirror_target:' + id); return t === 'rider' || t === 'drive' ? t : (riderOn(id) ? 'both' : 'drive'); };
const LABEL = { drive: '', rider: '🚕 *ריידר*' }; // הדרייבוט הוא ברירת המחדל — בלי כותרת, כמו בדרייבוט המקורי בוואטסאפ
const NAME = { drive: 'דרייבוט', rider: 'ריידר' };
const pre = which => which === 'rider' ? 'R:' : '';

// מזהה כפתור מוואטסאפ -> מה ללחוץ (R: בהתחלה = ריידר)
export function parseChoiceId(raw) {
  let id = String(raw || '');
  let which = 'drive';
  if (id.startsWith('R:')) { which = 'rider'; id = id.slice(2); }
  const mlx = id.match(/^l([xf])\|(\w+)$/);
  if (mlx) return { list: { kind: mlx[1], key: mlx[2] } };
  const max = id.match(/^ax\|(\w+)\|(\d+)\|(\w+)$/);
  if (max) return { ax: { which: max[1], key: max[2], h: max[3] } };
  const mact = id.match(/^act\|(\w+)\|(\d+)$/);
  if (mact) return { act: { which: mact[1], key: mact[2] } };
  const ms = id.match(/^sr\|(cont|menu|new)$/);
  if (ms) return { quick: 'sr_' + ms[1] };
  const mq = id.match(/^q\|(\w+)$/);
  if (mq) return { quick: mq[1] };
  const mo = id.match(/^role\|(driver|dispatcher)$/);
  if (mo) return { role: mo[1] };
  const ma = id.match(/^ask\|(drive|rider|both)$/);
  if (ma) return { ask: ma[1] };
  const mc = id.match(/^c\|([א-ת]{1,4})$/);
  if (mc) return { cmd: mc[1], which };
  const mr = id.match(/^r\|(\d+)\|(\d+)$/);
  if (mr) return { msgId: Number(mr[1]), idx: Number(mr[2]), rich: true, which };
  const mb = id.match(/^b\|(\d+)\|(\d+)$/);
  if (mb) return { msgId: Number(mb[1]), idx: Number(mb[2]), which };
  return null;
}

const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/$/, '');
export const connectText = d => `שלום ${d.name} 👋\nכדי לקבל את הדרייבוט שלך כאן בוואטסאפ, צריך לחבר פעם אחת את הטלגרם שלך:\n${PUBLIC_URL}/c/${d.token}\n\nחשוב: להתחבר עם החשבון שבו אתה עובד בדרייבוט, ולהקליד את הקוד רק בדף — לא לשלוח אותו לאף אחד.`;

// שליחת קישור התחברות לכל הסדרנים הפעילים שעוד לא חיברו טלגרם (מהמנהל)
export async function inviteUnconnected() {
  const list = Dispatchers.all().filter(d => d.active && !d.tg_session);
  let n = 0;
  for (const d of list) {
    const id = await sendWa(d.wa_phone, connectText(d));
    if (id) { n++; setSetting('approved:' + d.id, '1'); }
    await new Promise(r => setTimeout(r, 6000 + Math.random() * 6000)); // לאט — שוואטסאפ לא יחסום
  }
  return { sent: n, total: list.length };
}

// הפעלה לכל הסדרנים המחוברים + הודעת פתיחה (מהמנהל)
export async function inviteAll() {
  const list = Dispatchers.all().filter(d => d.active && d.tg_session);
  let n = 0;
  for (const d of list) {
    setSetting('mirror:' + d.id, '1');
    st(d.id).seq = null;
    const id = await sendWa(d.wa_phone, `שלום ${d.name} 👋\n✅ *הדרייבוט והריידר שלך עכשיו גם בוואטסאפ*\nהודעות משניהם מגיעות לכאן, ומה שתכתוב עובר לשניהם. רק לאחד: *רק דרייבוט* / *רק ריידר*.\nלכיבוי הבוט כאן: *כבה*`);
    if (id) n++;
    await new Promise(r => setTimeout(r, 4000 + Math.random() * 3000));
  }
  return { sent: n, total: list.length };
}

const clean = t => String(t || '').replace(/[\u200e\u200f]/g, '').replace(/\n{3,}/g, '\n\n').trim();

function format(ev, which = 'drive') {
  const P = pre(which);
  const btns = buttonsOfMsg(ev.msg);
  const mode = getSetting('mirror_ui') || 'buttons';
  // הודעה עשירה עם כפתורים בתוכה — משתמשים במבנה האמיתי שלה
  let rp = null;
  try { rp = richParts(ev.msg); } catch (e) { console.log('richParts', e.message); }
  if (rp) {
    const list = rp.items.map((it, i) => ({ which, id: `${P}r|${ev.msg.id}|${i}`, title: clean(it.text).replace(/\s*\|\s*/, ' ').trim() || String(i + 1), desc: clean(it.desc), msgId: ev.msg.id,
      cmd: (it.text.match(/\|\s*([א-ת]{1,4})\s*[•·]/) || [])[1] }));
    btns.forEach((b, i) => {
      const t = clean(b.text);
      if (list.some(x => x.title.replace(/\s/g, '') === t.replace(/\s*\|\s*/, ' ').trim().replace(/\s/g, ''))) return;
      list.push({ which, id: `${P}b|${ev.msg.id}|${i}`, title: t.replace(/\s*\|\s*/, ' ').trim(), desc: '', msgId: ev.msg.id });
    });
    let out = `${LABEL[which] ? LABEL[which] + '\n' : ''}${rp.header.map(clean).join('\n\n').trim() || '(הודעה)'}`;
    list.menuTitle = rp.title;
    if (list.length && mode !== 'buttons') {
      out += '\n━━━━━━━━━━\n' + list.map((b, i) => `*${i + 1}* ${b.title}${b.desc ? `\n     _${b.desc}_` : ''}`).join('\n');
      if (mode === 'numbers') out += '\n\n↩️ השב במספר כדי ללחוץ';
    }
    return { text: out, n: list.length, list, menuTitle: clean(rp.title) };
  }
  const lines = clean(ev.text).split('\n');
  const RE_CMD = /^\s*(\S*)\s*\|\s*([א-ת]{1,4})\s*[•·]\s*(.+)$/;   // "📣 | נק • נסיעה קיימת"
  const RE_ITEM = /^\s*(\S*)\s*\|\s*([^•·|]{2,40})$/;             // "⚙️ | הגדרות סדרן" (בלי פקודה)
  const isSep = l => /^[\s—–\-_•.]*$/.test(l);
  const head = [], items = [];
  let inMenu = false;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (/לכל הפעולות/.test(l)) { inMenu = true; continue; }
    const mc = l.match(RE_CMD);
    const mi = !mc && inMenu ? l.match(RE_ITEM) : null;
    if (mc || mi) {
      inMenu = true;
      // שורת התיאור שמתחת לפקודה
      let desc = '';
      let j = i + 1;
      while (j < lines.length && isSep(lines[j])) j++;
      if (j < lines.length && !RE_CMD.test(lines[j]) && !RE_ITEM.test(lines[j])) { desc = lines[j].trim(); i = j; }
      items.push(mc ? { emoji: mc[1], cmd: mc[2], label: mc[3].trim(), desc } : { emoji: mi[1], cmd: null, label: mi[2].trim(), desc });
      continue;
    }
    if (inMenu && isSep(l)) continue;
    head.push(l);
  }
  const headText = head.join('\n').replace(/\n{3,}/g, '\n\n').trim();

  // הכפתורים: כפתורים אמיתיים של הדרייבוט + פקודות מהטקסט, בלי כפילויות
  const list = btns.map((b, i) => {
    const t = clean(b.text);
    const m = t.match(RE_CMD);
    const it = m && items.find(x => x.cmd === m[2]);
    return { which, id: `${P}b|${ev.msg.id}|${i}`, title: m ? `${m[1]} ${m[2]} • ${m[3]}`.trim() : (t || String(i + 1)), desc: it?.desc || '', cmd: m?.[2], msgId: ev.msg.id };
  });
  for (const it of items) {
    if (!it.cmd) continue; // פריט בלי פקודה (הגדרות סדרן) — אין מה לשלוח
    if (list.some(x => x.cmd === it.cmd)) continue;
    list.push({ which, id: `${P}c|${it.cmd}`, title: `${it.emoji} ${it.cmd} • ${it.label}`.trim(), desc: it.desc, cmd: it.cmd, msgId: ev.msg.id });
  }

  let out = `${LABEL[which] ? LABEL[which] + '\n' : ''}${headText || '(הודעה)'}`;
  if (list.length && mode !== 'buttons') {
    out += '\n━━━━━━━━━━\n' + list.map((b, i) => `*${i + 1}* ${b.title}${b.desc ? `\n     _${b.desc}_` : ''}`).join('\n');
    if (mode === 'numbers') out += '\n\n↩️ השב במספר כדי ללחוץ';
  }
  return { text: out, n: list.length, list };
}

// לחיצה על כפתור / בחירה בסקר בוואטסאפ
export async function handleButton(d, msgId, idx, reply, cmd, rich, which = 'drive') {
  if (cmd) { // פקודת טקסט (נ, נק, ס...) — נשלחת לבוט שממנו הגיע הכפתור
    touch(d);
    try { await mirrorSend(d, cmd, which); } catch (e) { await reply('❌ ' + e.message); }
    return;
  }
  touch(d);
  const busy = busyDispatchers.has(d.id);
  if (which === 'drive' && busy) return reply('⏳ רגע — המערכת מתעדת עכשיו נסיעה שלך מהקבוצה. נסה שוב בעוד חצי דקה');
  try {
    const r = rich ? await mirrorClickRich(d, msgId, idx, which) : await mirrorClick(d, msgId, idx, which);
    if (r?.alert) await reply('💬 ' + r.alert);
    if (r?.url) await reply(r.web ? '💳 לחץ כדי לפתוח:\n' + shorten(r.url) : '🔗 ' + (r.url.length > 120 ? shorten(r.url) : r.url));
    if (!r?.alert && !r?.url) console.log('mirror click result empty', which);
  } catch (e) { await reply('❌ ' + e.message); }
}

let dumps = 0;
function dumpRich(msg) {
  if (dumps >= 6 || !msg?.richMessage) return;
  dumps++;
  const seen = new WeakSet();
  const j = JSON.stringify(msg.richMessage, (k, v) => {
    if (k === 'photos' || k === 'documents' || k === 'originalArgs') return undefined;
    if (v && typeof v === 'object') { if (seen.has(v)) return undefined; seen.add(v); }
    if (v && v.type === 'Buffer') return '<buf>';
    return v;
  });
  console.log('RICH', j.slice(0, 3500));
}

const RE_STOPBTN = /עצור|עצירת|הפסק|השהה|השהיית|סיום חיפוש|ביטול חיפוש/;
function rememberStop(d, which, msg) {
  try {
    const bi = buttonsOfMsg(msg).findIndex(b => RE_STOPBTN.test(clean(b.text)));
    let ri = -1; if (bi < 0) { const rp = richParts(msg); ri = rp ? rp.items.findIndex(x => RE_STOPBTN.test(clean(x.text))) : -1; }
    if (bi >= 0 || ri >= 0) setSetting(`stopbtn:${which}:${d.id}`, JSON.stringify({ msgId: msg.id, idx: bi >= 0 ? bi : ri, rich: bi < 0, at: Date.now() }));
  } catch {}
}
async function stopSearch(d, to, reply) {
  for (const w of to) {
    let b = null; try { b = JSON.parse(getSetting(`stopbtn:${w}:${d.id}`) || 'null'); } catch {}
    if (b && Date.now() - b.at < 24 * 3600e3) {
      try { await (b.rich ? mirrorClickRich(d, b.msgId, b.idx, w) : mirrorClick(d, b.msgId, b.idx, w)); setSetting(`stopbtn:${w}:${d.id}`, ''); continue; } catch (e) { console.log('stopbtn', w, e.message); }
    }
    await sendTo(d, 'עצור', [w], reply);
  }
}
// עריכות: הדרייבוט מעדכן את הודעת הפרסום כל כמה שניות (מונים, זמן). לא שולחים הודעה על כל עריכה:
// מתעלמים משינוי של מספרים בלבד, מחכים שההודעה תירגע, ולכל היותר 3 עדכונים להודעה.
const EDIT_QUIET_MS = 20e3, EDIT_MAX = 3;
// הודעת פרסום "חיה": הדרייבוט מעדכן אותה כל רגע (תגבור 1→8, מונים). בוואטסאפ עורכים את אותה הודעה במקום לשלוח חדשה.
const RE_LIVE = /מחפש עבורך נהג|תגבור|בטיפול כבר|נשלח עד עכשיו|הנסיעה נשלחה ל|ממשיך כעת לאתר|הפרסום הסתיים|הפרסום נעצר/;
const LIVE_EDIT_MS = 5000, LIVE_MAX_AGE = 14 * 60e3; // וואטסאפ מאפשר לערוך הודעה עד 15 דקות
async function forward(d, s, ev, which = 'drive') {
  rememberStop(d, which, ev.msg);
  // רשימת נהגים ארוכה (ניהול חיובים) — מאחדים לסיכום אחד + אקסל, במקום עשרות הודעות
  if (isListChunk(clean(ev.text)) && !buttonsOfMsg(ev.msg).length) return bufferList(d, s, ev, which);
  dumpRich(ev.msg);
  const tkey = which + ':' + ev.msg.id;
  s.live = s.live || new Map();
  const live = s.live.get(tkey);
  if (live && Date.now() - live.at < LIVE_MAX_AGE) return liveUpdate(d, s, ev, which, live);
  const prev = s.lastText.get(tkey);
  const txt = clean(ev.text);
  const btnSig = buttonsOfMsg(ev.msg).map(b => b.text).join('|');
  const sig = txt.replace(/[\d.,:]+/g, '#') + '#' + btnSig;
  if (prev === sig) return; // עריכה בלי שינוי אמיתי (רק מספרים / זמן)
  s.lastText.set(tkey, sig);
  if (s.lastText.size > 300) s.lastText.delete(s.lastText.keys().next().value);
  if (prev === undefined) return sendNow(d, s, ev, which, false, tkey);
  s.edits = s.edits || new Map();
  const e = s.edits.get(tkey) || { n: 0 };
  if (e.n >= EDIT_MAX) return;
  e.ev = ev;
  clearTimeout(e.timer);
  e.timer = setTimeout(() => { e.n++; sendNow(d, s, e.ev, which, true, tkey).catch(err => console.log('edit fwd', err.message)); }, EDIT_QUIET_MS);
  s.edits.set(tkey, e);
  if (s.edits.size > 200) s.edits.delete(s.edits.keys().next().value);
}

// עדכון הודעה חיה: עריכה של אותה הודעה (לכל היותר כל 3.5 שניות); כפתורים חדשים — הודעת כפתורים חדשה
function liveUpdate(d, s, ev, which, live) {
  live.ev = ev;
  if (live.timer) return;
  const wait = Math.max(0, LIVE_EDIT_MS - (Date.now() - (live.lastEdit || 0)));
  live.timer = setTimeout(async () => {
    live.timer = null; live.lastEdit = Date.now();
    try {
      const { text, n, list, menuTitle } = format(live.ev, which);
      const raw = clean(live.ev.text);
      const body = (live.prefix || '') + liveText(text, raw);
      if (body !== live.text) { live.text = body; await sendWa(d.wa_phone, body, [], null, { edit: live.textId }); }
      if (n) actTrack(s, which, live.actKey, live.ev.msg.id);
      reactFor(d, live.anchor, raw);
    } catch (e) { console.log('live edit', e.message); }
  }, wait);
}
function liveText(text, raw) {
  // בהודעה החיה הכפתורים נשלחים בנפרד — מורידים את רשימת הכפתורים מהטקסט (במצב מספרים)
  let note = '';
  if (/הפרסום הסתיים/.test(raw)) {
    const g = (raw.match(/(\d[\d,]*)\s*קבוצות וירטואליות/) || [])[1], pub = (raw.match(/(\d[\d,]*)\s*קבוצות ציבוריות/) || [])[1];
    const free = (raw.match(/מתוכם\s*(\d[\d,]*)\s*פנויים/) || [])[1], asked = (raw.match(/(\d+)\s*נהגים ביקשו/) || [])[1];
    note = `\n\nℹ️ *הנסיעה פורסמה*${g ? ` ל-${g} קבוצות וירטואליות` : ''}${pub ? ` ו-${pub} ציבוריות` : ''}${free ? ` (${free} נהגים פנויים)` : ''}.` +
      (asked === '0' ? '\nסבב הפרסום הסתיים ועוד אף נהג לא ביקש — הנסיעה שמורה ברשימת הפתוחות. *אין צורך לפרסם שוב.*' : '');
  }
  return text.split('\n━━━━━━━━━━\n*1*')[0] + note;
}
async function sendButtons(d, s, which, ev, list, menuTitle, quoteId) {
  const waId = await sendWa(d.wa_phone, '⚙️ *ביצוע פעולות לנסיעה*', list, menuTitle, { quoteId });
  if (waId) {
    s.byWa.set(waId, which);
    s.listByWa = s.listByWa || new Map(); s.listByWa.set(waId, list);
  }
  s.lastMenu = { msgId: ev.msg.id, n: list.length, list };
}
// מיפוי טלגרם ↔ וואטסאפ: כל הודעה של הבוט מצטטת את הנסיעה שלה (לפי "תשובה" בטלגרם, או לפי שם הנסיעה / מספר)
function tmap(s) { if (!s.tg2wa) { s.tg2wa = new Map(); s.anchor = new Map(); } return { wa: s.tg2wa, anchor: s.anchor }; }
const trim = m => { if (m.size > 600) m.delete(m.keys().next().value); };
const rideTitleOf = raw => raw.replace(/^[^\p{L}\d]+/u, '').split('\n')[0].replace(/[+\d-]{7,}/g, '').trim().split(/\s+/).slice(0, 3).join(' ');
// מיפוי שנשמר גם אחרי הפעלה מחדש: הודעת טלגרם / מספר נסיעה -> הודעת וואטסאפ (כדי לצטט גם נסיעות ישנות)
function pmap(d, s) {
  if (!s.pm) { try { s.pm = JSON.parse(getSetting('rmap:' + d.id) || 'null'); } catch {} s.pm = s.pm || { tg: {}, ride: {} }; }
  return s.pm;
}
function pmSave(d, s) {
  const pm = s.pm; if (!pm) return;
  for (const key of ['tg', 'ride']) { const ks = Object.keys(pm[key]); if (ks.length > 120) for (const x of ks.slice(0, ks.length - 120)) delete pm[key][x]; }
  clearTimeout(s.pmTimer); s.pmTimer = setTimeout(() => setSetting('rmap:' + d.id, JSON.stringify(pm)), 2000);
}
async function rideCtx(d, s, ev, raw, which) {
  const { wa, anchor } = tmap(s);
  const pm = pmap(d, s);
  const k = id => which + ':' + id;
  const ids = [...raw.matchAll(/נסיעה\s*(?:מספר\s*)?(\d{6,})/g)].map(x => x[1]);
  const rides = (s.rides || []).filter(x => x.which === which && Date.now() - x.at < 6 * 3600e3);
  const byText = t => rides.slice().reverse().find(x => (x.title && t.includes(x.title)) || ids.some(i => x.ids.has(i)));
  const rt = ev.msg.replyTo?.replyToMsgId;
  let a = null, q = null, prefix = '';
  if (rt) {
    a = anchor.get(k(rt)) || null;
    q = wa.get(k(rt)) ? { id: wa.get(k(rt)) } : pm.tg[k(rt)] || null;
  }
  if (!a && !q) a = byText(raw) || null;
  if (!a && !q) { const hit = ids.map(i => pm.ride[which + ':' + i]).find(Boolean); if (hit) q = hit; }
  if (!a && !q && (rt || ids.length)) {
    // נסיעה שלא עברה בוואטסאפ (או לפני הפעלה מחדש) — מוצאים את שם הנסיעה בטלגרם ומציינים אותו
    try {
      const c = await mirrorConv(d, which);
      let ot = '';
      if (rt) { const [orig] = await c.client.getMessages(c.bot, { ids: [rt] }); ot = clean(msgText(orig)); }
      if (!ot && ids.length) {
        const msgs = await c.client.getMessages(c.bot, { limit: 60 });
        const m = msgs.find(x => x.id !== ev.msg.id && ids.some(i => msgText(x).includes(i)) && /מוצא|₪|ש\b|\d+ש/.test(msgText(x)));
        ot = m ? clean(msgText(m)) : '';
      }
      const title = ot && rideTitleOf(ot.replace(/^נ\s+/, '').replace(/^👇.*\n/, ''));
      if (title) prefix = `🔗 *לנסיעה:* ${title}\n`;
    } catch {}
  }
  if (a) ids.forEach(i => a.ids.add(i));
  const opt = q ? { quoteId: q.id, quoteText: q.txt } : a ? (a.first ? { quoteId: a.first, quoteText: a.firstTxt } : { quote: a.user }) : {};
  return { a, opt, prefix, remember: (waId, txt) => {
    if (!waId) return;
    const short = String(txt || '').slice(0, 300);
    wa.set(k(ev.msg.id), waId); trim(wa);
    pm.tg[k(ev.msg.id)] = { id: waId, txt: short };
    const root = q || (a && a.first ? { id: a.first, txt: a.firstTxt } : { id: waId, txt: short });
    for (const i of ids) if (!pm.ride[which + ':' + i]) pm.ride[which + ':' + i] = root;
    if (a) { anchor.set(k(ev.msg.id), a); trim(anchor); if (!a.first) { a.first = waId; a.firstTxt = short; } for (const i of a.ids) if (!pm.ride[which + ':' + i]) pm.ride[which + ':' + i] = { id: a.first, txt: a.firstTxt }; }
    pmSave(d, s);
  } };
}
async function reactFor(d, a, raw) {
  if (!a?.user?.key) return;
  const asked = Number((raw.match(/(\d+)\s*נהגים ביקשו/) || [])[1] || 0);
  const emoji = /בוטלה/.test(raw) ? '❌' : /נשלח לנהג/.test(raw) ? '✅' : asked > 0 ? '🙋' : /הפרסום נעצר|החיפוש הושהה|עצירת הפרסום בוצעה/.test(raw) ? '⏸️' : /מחפש עבורך|מפורסם|בפרסום|תגבור|ממשיך כעת|הפרסום הסתיים|חיפוש הנהג/.test(raw) ? '🔎' : null;
  if (emoji && emoji !== a.emoji) { a.emoji = emoji; await sendWa(d.wa_phone, '', [], null, { react: { key: a.user.key, emoji } }); }
}
async function sendNow(d, s, ev, which, isEdit, tkey) {
  const { text, n, list, menuTitle } = format(ev, which);
  if (!n && /\(הודעה\)\s*$/.test(text) && text.split('\n').length <= 2) return; // הודעה ריקה (סטיקר / אנימציה) — לא שולחים
  const raw = clean(ev.text);
  if (/שלח לי כעת את הטקסט/.test(raw)) s.expectRide = Date.now();
  // שרשור: הודעות של אותה נסיעה מצטטות את הנסיעה (כמו בדרייבוט המקורי בוואטסאפ)
  const ctx = await rideCtx(d, s, ev, raw, which);
  const r = ctx.a, opt = ctx.opt;
  // הודעה חיה (פרסום): טקסט נפרד שאפשר לערוך + הודעת כפתורים
  if (!isEdit && tkey && which === 'drive' && RE_LIVE.test(raw)) {
    const body = ctx.prefix + liveText(text, raw);
    const textId = await sendWa(d.wa_phone, body, [], null, opt);
    if (textId) {
      s.byWa.set(textId, which);
      ctx.remember(textId, body);
      const live = { textId, at: Date.now(), text: body, prefix: ctx.prefix, anchor: r, btnSig: (list || []).map(x => x.title).join('|') };
      s.live.set(tkey, live); if (s.live.size > 100) s.live.delete(s.live.keys().next().value);
      // כפתור פעולות אחד לכל נסיעה — בלחיצה מוצגות הפעולות העדכניות של הנסיעה
      const actKey = String(r ? r.at : ev.msg.id);
      live.actKey = actKey;
      if (n) {
        const fresh = actTrack(s, which, actKey, ev.msg.id);
        if (fresh) await sendActList(d, s, which, actKey, list, menuTitle, textId);
      }
      await reactFor(d, r, raw);
      return;
    }
  }
  const waId = await sendWa(d.wa_phone, (isEdit && !r && !opt.quoteId ? '✏️ *עדכון* · ' : '') + ctx.prefix + liveText(text, raw).replace(/^/, '') + (text.includes('\n━━━━━━━━━━\n*1*') ? '\n━━━━━━━━━━\n*1*' + text.split('\n━━━━━━━━━━\n*1*')[1] : ''), list, menuTitle, opt);
  ctx.remember(waId, text);
  await reactFor(d, r, raw);
  if (waId) { s.byWa.set(waId, which); if (s.byWa.size > 300) s.byWa.delete(s.byWa.keys().next().value); }
  if (n) s.lastMenu = { msgId: ev.msg.id, n, list };
  if (waId && n) { s.listByWa = s.listByWa || new Map(); s.listByWa.set(waId, list); if (s.listByWa.size > 300) s.listByWa.delete(s.listByWa.keys().next().value); }
}

async function pollOne(d, which = 'drive') {
  const s = st(d.id);
  s.seqs = s.seqs || {};
  if (s.seq === null) { s.seqs = {}; s.seq = 0; } // איפוס (הפעלה מחדש) — לא שולחים הודעות ישנות
  const c = await mirrorConv(d, which);
  await c.poll();
  s.ignore = s.ignore || new Set();
  const busy = which === 'drive' && busyDispatchers.has(d.id);
  if (busy) s.quietUntil = Date.now() + 45e3; // תיעוד מקבוצת "מי קיבל" — גם התשובות המאוחרות של הדרייבוט לא עוברות
  const quiet = which === 'drive' && Date.now() < (s.quietUntil || 0);
  if (s.seqs[which] == null || s.probing || quiet) {
    if (quiet) for (const e of c.events.filter(e => e.seq > (s.seqs[which] ?? c.seq))) s.ignore.add(which + ':' + e.msg.id);
    if (s.ignore.size > 500) s.ignore.delete(s.ignore.values().next().value);
    s.seqs[which] = c.seq; return;
  }
  const evs = c.events.filter(e => e.seq > s.seqs[which]);
  s.seqs[which] = c.seq;
  for (const ev of evs) { if (s.ignore.has(which + ':' + ev.msg.id)) continue; await forward(d, s, ev, which); }
}

// ריידר שלא נגיש לסדרן — לא מנסים שוב כל 3 שניות
const riderFail = new Map();
async function pollRider(d) {
  if (!riderOn(d.id)) return;
  const f = riderFail.get(d.id);
  if (f && Date.now() < f.until) return;
  try { await pollOne(d, 'rider'); riderFail.delete(d.id); }
  catch (e) {
    const n = (f?.n || 0) + 1;
    riderFail.set(d.id, { n, until: Date.now() + Math.min(30 * 60e3, 60e3 * 2 ** n) });
    if (n <= 2) console.log('rider poll', d.id, e.errorMessage || e.message);
  }
}

let running = false;
const withTimeout = (p, ms, what) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(what + ' timeout')), ms))]);
export let mirrorBeat = Date.now();
export function startMirror() {
  setInterval(async () => {
    mirrorBeat = Date.now();
    if (running) return;
    running = true;
    try {
      const list = Dispatchers.all().filter(d => d.active && d.tg_session && mirrorOn(d.id));
      for (const d of list) {
        const s = st(d.id);
        // סדרן פעיל ב-10 הדקות האחרונות — כל 3 שניות; אחרת כל ~15 שניות (בשביל התראות כמו "בקשת נסיעה חדשה")
        const fast = Date.now() - s.lastActive < 10 * 60 * 1000;
        if (!fast && (s.tick = (s.tick || 0) + 1) % 5 !== 0) continue;
        // הגבלת זמן — דרייבוט/וואטסאפ תקוע לא יעצור את כל הסדרנים
        try { await withTimeout(pollOne(d), 45e3, 'poll'); } catch (e) { if (!/disconnected/i.test(e.message)) console.log('mirror poll', d.id, e.message); }
        try { await withTimeout(pollRider(d), 45e3, 'rider'); } catch (e) { console.log('rider poll', d.id, e.message); }
      }
    } finally { running = false; }
  }, 3000);
}

// הודעה פרטית מסדרן לבוט בוואטסאפ
export async function handlePrivate(d, text, quotedWaId, reply, incoming) {
  const s = st(d.id);
  touch(d);
  const t = text.replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').trim();
  const tw = t.replace(/[.!?,🤖\s]+$/u, '').replace(/^[🤖\s]+/u, '');

  if (/^(כבה|כבה בוט|stop)$/i.test(t)) {
    setSetting('mirror:' + d.id, '0');
    return reply('⏸️ הבוט בוואטסאפ כבוי. לחזרה כתוב *התחל*');
  }
  if (!d.tg_session) return reply(connectText(d));
  // מעבר בין הבוטים: "ריידר" / "דרייבוט"
  if (/^(ריידר|רק ריידר|rider)$/i.test(t)) {
    setSetting('mirror:' + d.id, '1');
    setSetting('rider_off:' + d.id, '0');
    setSetting('mirror_target:' + d.id, 'rider');
    riderFail.delete(d.id);
    try { await pollOne(d, 'rider'); } catch (e) { return reply('❌ לא הצלחתי להתחבר לריידר שלך בטלגרם: ' + (e.errorMessage || e.message)); }
    return quickMenu(d, reply, 'rider');
  }
  if (/^(שניהם|שתיהם|שני הבוטים|הכל)$/.test(t)) {
    setSetting('mirror:' + d.id, '1');
    setSetting('rider_off:' + d.id, '0');
    setSetting('mirror_target:' + d.id, 'both');
    riderFail.delete(d.id);
    return reply('🤖🚕 *עכשיו לשני הבוטים*\nמה שתכתוב (למשל *פ בב*) עובר גם לדרייבוט וגם לריידר.\nרק לאחד מהם: *רק דרייבוט* / *רק ריידר*');
  }
  // "דרייבוט" — תפריט מהיר בכפתורים (נהג / סדרן)
  if (/^(דרייבוט|דרייבט|דריבוט|drivebot)$/i.test(tw) && mirrorOn(d.id)) {
    // מעכשיו הכל הולך רק לדרייבוט — עד שכותבים "ריידר" או "שניהם"
    setSetting('mirror_target:' + d.id, 'drive');
    return quickMenu(d, reply);
  }
  if (/^(רק דרייבוט)$/.test(t) && mirrorOn(d.id) && targetOf(d.id) !== 'drive') {
    setSetting('mirror_target:' + d.id, 'drive');
    return reply('🤖 *עכשיו רק לדרייבוט*\nמה שתכתוב עובר רק לדרייבוט.\nלשני הבוטים כתוב *שניהם*, רק לריידר כתוב *ריידר*');
  }
  if (!mirrorOn(d.id) || /^(דרייבוט|התחל|start)$/i.test(t)) {
    const first = !mirrorOn(d.id);
    setSetting('mirror:' + d.id, '1');
    s.seq = null;
    try { await pollOne(d); } catch {}
    if (first || /^(דרייבוט|התחל|start)$/i.test(t)) {
      setSetting('mirror_target:' + d.id, 'both');
      await reply('✅ *הבוטים שלך מחוברים לוואטסאפ*\nהודעות מהדרייבוט 🤖 ומהריידר 🚕 יגיעו לכאן.\nמה שתכתוב עובר לשניהם. רק לאחד: *רק דרייבוט* / *רק ריידר*, ולחזרה לשניהם: *שניהם*.\nלכיבוי הבוט כאן: *כבה*');
      if (/^דרייבוט$/.test(t)) { setSetting('mirror_target:' + d.id, 'drive'); return quickMenu(d, reply); }
      if (/^(דרייבוט|התחל|start)$/i.test(t)) return;
    }
  }
  // לאיזה בוט: אם השבת על הודעה — לבוט שלה; אחרת לבוט הפעיל
  const quotedWhich = quotedWaId && s.byWa.get(quotedWaId);
  let which = quotedWhich || targetOf(d.id);

  // מספר = לחיצה על כפתור (של ההודעה שעליה השבת, או של התפריט האחרון)
  const num = t.match(/^(\d{1,2})$/);
  const list = (quotedWaId && s.listByWa?.get(quotedWaId)) || s.lastMenu?.list || [];
  if (num && Number(num[1]) >= 1 && Number(num[1]) <= list.length) {
    const it = list[Number(num[1]) - 1];
    const ch = parseChoiceId(it.id);
    if (ch?.ask) return handleAsk(d, ch.ask, reply);
    if (ch?.quick) return handleQuick(d, ch.quick, reply);
    if (ch?.act) return handleAct(d, ch.act, reply);
    if (ch?.ax) return handleAx(d, ch.ax, reply);
    if (ch?.list) return handleList(d, ch.list, reply);
    if (ch?.role) return handleRole(d, ch.role, reply);
    if (ch) return handleButton(d, ch.msgId, ch.idx, reply, ch.cmd || (ch.msgId == null ? it.cmd : null), ch.rich, ch.which);
  }

  // כתב בעצמו את שם הכפתור (למשל "תפריט" / "סגירת חשבון") — כמו לחיצה על הכפתור בתפריט שלנו
  if (!quotedWhich && s.lastMenu && s.lastMenu.msgId === null && Date.now() - (s.lastMenu.at || 0) < 15 * 60e3) {
    const norm = x => String(x).replace(/[^\p{L}\p{N}\s]/gu, '').replace(/\s+/g, ' ').trim();
    const nt = norm(t);
    const strip = x => x.replace(/^(?:(?:אני|רק)\s+)*ב?/, '');
    const hit = nt && s.lastMenu.list.find(o => { const no = norm(o.title); return no === nt || strip(no) === strip(nt); });
    if (hit) {
      s.lastMenu = null;
      const ch = parseChoiceId(hit.id);
      if (ch?.ask) return handleAsk(d, ch.ask, reply);
      if (ch?.quick) return handleQuick(d, ch.quick, reply);
      if (ch?.role) return handleRole(d, ch.role, reply);
      if (ch?.ax) return handleAx(d, ch.ax, reply);
      if (ch?.list) return handleList(d, ch.list, reply);
    }
  }

  // "עצור" — עוצר את ההפצה בבוטים שאליהם נשלח החיפוש האחרון
  if (/^(עצור|הפסק)$/.test(t) && !quotedWhich) {
    const to = s.lastSearch && Date.now() - s.lastSearch.at < 6 * 3600e3 ? s.lastSearch.to : (which === 'both' ? ['drive', 'rider'] : [which]);
    setSearch(d.id, null);
    return stopSearch(d, to, reply);
  }

  // "פ ..." (חיפוש / פנוי) — שואלים בכפתורים לאן לשלוח
  if (/^פ(\s|$)/.test(t) && !quotedWhich && riderOn(d.id)) {
    s.pendingAsk = { text: t, at: Date.now() };
    const opts = [
      { id: 'ask|drive', title: '🤖 רק בדרייבוט', desc: '' },
      { id: 'ask|rider', title: '🚕 רק בריידר', desc: '' },
      { id: 'ask|both', title: '🤖🚕 בשניהם', desc: '' },
    ];
    const mode = getSetting('mirror_ui') || 'buttons';
    let msg = `🔎 *איפה לחפש?*\n${t}`;
    if (mode !== 'buttons') msg += '\n━━━━━━━━━━\n' + opts.map((o, i) => `*${i + 1}* ${o.title}`).join('\n') + '\n\n↩️ השב במספר';
    msg += '\n\n⏹️ *עצור* — עוצר את ההפצה';
    const waId = await sendWa(d.wa_phone, msg, opts, 'איפה לחפש?');
    s.lastMenu = { msgId: null, n: 3, list: opts, at: Date.now() };
    if (waId) { s.listByWa = s.listByWa || new Map(); s.listByWa.set(waId, opts); }
    return;
  }

  // אחרת — הטקסט עובר כמו שהוא לבוט/ים
  // עוגן לנסיעה: "נ <טקסט>" או טקסט הנסיעה אחרי שהבוט ביקש אותו
  if (incoming && (/^נ\s+\S/.test(t) || (s.expectRide && Date.now() - s.expectRide < 10 * 60e3 && !/^[נ\d]{1,2}$/.test(t)))) {
    const first = t.replace(/^נ\s+/, '').split('\n')[0].replace(/[+\d-]{7,}/g, '').trim();
    const anchor = { user: incoming, at: Date.now(), first: null, ids: new Set(), title: first.split(/\s+/).slice(0, 3).join(' '), which: which === 'rider' ? 'rider' : 'drive' };
    s.rides = (s.rides || []).filter(x => Date.now() - x.at < 6 * 3600e3).slice(-30);
    s.rides.push(anchor);
    s.pendingAnchor = anchor;
    s.expectRide = null;
  }
  if (/^פ(\s|$)/.test(t)) setSearch(d.id, { text: t, to: which === 'both' ? ['drive', 'rider'] : [which], at: Date.now() });
  return sendTo(d, t, which === 'both' ? ['drive', 'rider'] : [which], reply);
}

async function sendTo(d, t, to, reply) {
  const busy = busyDispatchers.has(d.id);
  for (const w of to) {
    if (w === 'rider' && !riderOn(d.id)) continue;
    if (w === 'drive' && busy) { await reply('⏳ לדרייבוט לא נשלח — המערכת מתעדת עכשיו נסיעה שלך מהקבוצה. נסה שוב בעוד חצי דקה'); continue; }
    try {
      const out = await mirrorSend(d, t, w);
      const a = st(d.id).pendingAnchor;
      if (a && out?.id && a.which === w) { tmap(st(d.id)).anchor.set(w + ':' + out.id, a); st(d.id).pendingAnchor = null; }
    } catch (e) { await reply(`❌ לא נשלח ל${NAME[w]}: ` + (e.errorMessage || e.message)); }
  }
}

// בחירה בכפתור "איפה לחפש"
export async function handleAsk(d, ask, reply) {
  const s = st(d.id);
  touch(d);
  const p = s.pendingAsk;
  if (!p || Date.now() - p.at > 30 * 60e3) return reply('⌛ הבחירה פגה — כתוב שוב את החיפוש');
  s.pendingAsk = null;
  const to = ask === 'both' ? ['drive', 'rider'] : [ask === 'rider' ? 'rider' : 'drive'];
  s.lastSearch = { to, at: Date.now() };
  setSearch(d.id, { text: p.text, to, at: Date.now() });
  await sendTo(d, p.text, to, reply);
  await reply(`✅ נשלח ${ask === 'both' ? 'לדרייבוט ולריידר' : 'ל' + NAME[to[0]]}\n⏹️ *עצור* — עוצר את ההפצה`);
}

// ---------- תפריט מהיר: "דרייבוט" ----------
const QUICK = {
  drive: {
    driver: [
      { key: 'menu', title: '📋 תפריט', send: 'תפריט' },
      { key: 'close', title: '💳 סגירת חשבון', send: 'סגירת חשבון' },
      { key: 'charge', title: '🍓 הוספת חיוב', via: 'תפריט', click: 'הוספת חיוב' },
    ],
    dispatcher: [
      { key: 'ride', title: '📣 פרסום נסיעה', send: 'נ' },
      { key: 'close', title: '💳 סגירת חשבון', send: 'סגירת חשבון' },
      { key: 'menu', title: '📋 תפריט', send: 'תפריט' },
    ],
  },
  rider: {
    driver: [
      { key: 'rmenu', title: '📋 תפריט', send: 'תפריט' },
      { key: 'rbill', title: '🍓 חיובים וזיכויים', via: 'תפריט', click: 'חיובים וזיכויים' },
    ],
    dispatcher: [
      { key: 'rride', title: '🚖 ננ • נסיעה חדשה', send: 'ננ' },
      { key: 'rmenu', title: '📋 תפריט', send: 'תפריט' },
      { key: 'rbill', title: '🍓 חיובים וזיכויים', via: 'תפריט', click: 'חיובים וזיכויים' },
    ],
  },
};
const findQuick = key => { for (const w of ['drive', 'rider']) for (const r of ['driver', 'dispatcher']) { const it = QUICK[w][r].find(o => o.key === key); if (it) return { it, which: w }; } return null; };
const roleOf = id => getSetting('role:' + id);

async function sendMenu(d, text, opts, title) {
  const s = st(d.id);
  const mode = getSetting('mirror_ui') || 'buttons';
  let msg = text;
  if (mode !== 'buttons') msg += '\n━━━━━━━━━━\n' + opts.map((o, i) => `*${i + 1}* ${o.title}`).join('\n') + '\n\n↩️ השב במספר';
  let waId = await sendWa(d.wa_phone, msg, opts, title);
  console.log('quick menu', d.id, title, waId ? 'sent' : 'FAILED');
  if (!waId) waId = await sendWa(d.wa_phone, text + '\n━━━━━━━━━━\n' + opts.map((o, i) => `*${i + 1}* ${o.title}`).join('\n') + '\n\n↩️ השב במספר');
  s.lastMenu = { msgId: null, n: opts.length, list: opts, at: Date.now() };
  if (waId) { s.listByWa = s.listByWa || new Map(); s.listByWa.set(waId, opts); }
}

async function quickMenu(d, reply, which = 'drive') {
  const role = roleOf(d.id);
  if (!role) {
    st(d.id).roleFor = which;
    return sendMenu(d, '👋 *ברוך הבא לבוטיקס*\nכדי להציג לך את הכפתורים המתאימים — אתה נהג או סדרן?', [
      { id: 'role|driver', title: '🚖 אני נהג', desc: '' },
      { id: 'role|dispatcher', title: '🎧 אני סדרן', desc: '' },
    ], 'מי אתה?');
  }
  const opts = QUICK[which][role].map(o => ({ id: 'q|' + o.key, title: o.title, desc: '' }));
  const head = which === 'rider'
    ? `🚕 *ריידר*\nמה תרצה לעשות?\n\n_מעכשיו מה שתכתוב הולך רק לריידר. לדרייבוט כתוב *דרייבוט*, לשניהם *שניהם*_`
    : `🤖 *דרייבוט*\nמה תרצה לעשות?\n\n_מעכשיו מה שתכתוב הולך רק לדרייבוט. לריידר כתוב *ריידר*, לשניהם *שניהם*_`;
  return sendMenu(d, head, opts, 'פעולות מהירות');
}

export async function handleRole(d, role, reply) {
  setSetting('role:' + d.id, role === 'driver' ? 'driver' : 'dispatcher');
  touch(d);
  return quickMenu(d, reply, st(d.id).roleFor || 'drive');
}

export async function handleQuick(d, key, reply) {
  touch(d);
  if (key === 'sr_cont') {
    const last = getSearch(d.id) || JSON.parse(getSetting('search_last:' + d.id) || 'null');
    if (!last) return reply('🔎 אין חיפוש קודם — כתוב *פ* ואזור (למשל *פ בב*)');
    setSearch(d.id, { ...last, at: Date.now() });
    await sendTo(d, last.text, last.to, reply);
    return reply(`✅ *החיפוש חודש*\n🔎 ${last.text}\n⏹️ *עצור* — עוצר את ההפצה`);
  }
  if (key === 'sr_new') return reply('🔎 *חיפוש חדש*\nכתוב *פ* ואת האזור, למשל:\n*פ בב* · *פ א אשדוד 10*');
  if (key === 'sr_menu') return quickMenu(d, reply, 'drive');
  const f = findQuick(key);
  if (!f) return reply('❌ הכפתור לא מוכר — כתוב *דרייבוט* או *ריידר* לתפריט');
  return runAction(d, f.which, f.it, reply);
}

// פעולה: שליחת טקסט, או פתיחת התפריט של הבוט ולחיצה על הכפתור המתאים (בלי להציף את הוואטסאפ בתפריט)
export async function runAction(d, which, it, reply) {
  if (!it.via) return sendTo(d, it.send, [which], reply);
  if (which === 'drive' && busyDispatchers.has(d.id)) return reply('⏳ רגע — המערכת מתעדת עכשיו נסיעה שלך מהקבוצה. נסה שוב בעוד חצי דקה');
  const s = st(d.id);
  s.probing = true;
  try {
    const c = await mirrorConv(d, which);
    try { await c.poll(); } catch {}
    const cur = c.seq;
    await mirrorSend(d, it.via, which);
    const end = Date.now() + 15000;
    while (Date.now() < end) {
      await new Promise(r => setTimeout(r, 1200));
      try { await c.poll(); } catch {}
      for (const ev of c.events.filter(e => e.seq > cur).reverse()) {
        const m = ev.msg;
        const bi = buttonsOfMsg(m).findIndex(b => clean(b.text).includes(it.click));
        if (bi >= 0) { s.probing = false; const r = await mirrorClick(d, m.id, bi, which); if (r?.alert) await reply('💬 ' + r.alert); if (r?.url) await reply(r.web ? '💳 לחץ כדי לפתוח:\n' + shorten(r.url) : '🔗 ' + (r.url.length > 120 ? shorten(r.url) : r.url)); return; }
        let rp = null; try { rp = richParts(m); } catch {}
        const ri = rp ? rp.items.findIndex(x => clean(x.text).includes(it.click)) : -1;
        if (ri >= 0) { s.probing = false; const r = await mirrorClickRich(d, m.id, ri, which); if (r?.alert) await reply('💬 ' + r.alert); if (r?.url) await reply(r.web ? '💳 לחץ כדי לפתוח:\n' + shorten(r.url) : '🔗 ' + (r.url.length > 120 ? shorten(r.url) : r.url)); return; }
      }
    }
    s.probing = false;
    await reply(`❌ לא מצאתי את "${it.click}" בתפריט של ה${NAME[which]} — כתוב *תפריט*`);
  } catch (e) { await reply('❌ ' + (e.errorMessage || e.message)); }
  finally { s.probing = false; }
}

// ---------- בדיקה אוטומטית של פקודות (לוג בלבד, לא מעביר לוואטסאפ) ----------
function describeMsg(m) {
  let rp = null; try { rp = richParts(m); } catch {}
  const btns = buttonsOfMsg(m).map(b => clean(b.text));
  const items = rp ? rp.items.map(i => clean(i.text)) : [];
  return `#${m.id} text=${JSON.stringify(clean(rp ? rp.header.join(' / ') : msgText(m)).slice(0, 250))} btns=${JSON.stringify(btns)} rich=${JSON.stringify(items)} title=${JSON.stringify(rp?.title || '')}`;
}
export async function probe(d, steps) {
  const s = st(d.id);
  s.probing = true;
  try {
    for (const [which, text] of steps) {
      const c = await mirrorConv(d, which);
      await c.poll();
      const cur = c.seq;
      if (text.startsWith('click:')) {
        const want = text.slice(6);
        const [last] = await c.client.getMessages(c.bot, { limit: 1 });
        let rp = null; try { rp = richParts(last); } catch {}
        const bi = buttonsOfMsg(last).findIndex(b => clean(b.text).includes(want));
        const ri = rp ? rp.items.findIndex(i => clean(i.text).includes(want)) : -1;
        console.log('PROBE', which, 'click', want, 'btn', bi, 'rich', ri);
        try { if (bi >= 0) await mirrorClick(d, last.id, bi, which); else if (ri >= 0) await mirrorClickRich(d, last.id, ri, which); } catch (e) { console.log('PROBE click err', e.message); }
      } else {
        await mirrorSend(d, text, which);
        console.log('PROBE', which, 'sent', JSON.stringify(text));
      }
      const end = Date.now() + 12000;
      let seen = 0;
      while (Date.now() < end) {
        await new Promise(r => setTimeout(r, 1500));
        try { await c.poll(); } catch {}
        const evs = c.events.filter(e => e.seq > cur);
        if (evs.length > seen) { for (const ev of evs.slice(seen)) console.log('PROBE', which, '<-', describeMsg(ev.msg)); seen = evs.length; }
        if (seen && Date.now() > end - 6000) break;
      }
      if (!seen) console.log('PROBE', which, '<- (no reply)');
      await new Promise(r => setTimeout(r, 2500));
    }
  } finally { s.probing = false; s.seq = null; }
}

// בדיקה של כל כפתורי התפריט המהיר — עם לוג של מה שהבוט החזיר
export async function probeQuick(d, keys) {
  const s = st(d.id);
  for (const key of keys) {
    const f = findQuick(key);
    const c = await mirrorConv(d, f.which);
    try { await c.poll(); } catch {}
    const cur = c.seq;
    const replies = [];
    s.probing = true; // שלא יישלח לוואטסאפ
    const origProbe = runAction;
    try {
      if (f.it.via) {
        await runActionQuiet(d, f.which, f.it, async t => replies.push(t));
      } else await mirrorSend(d, f.it.send, f.which);
    } catch (e) { replies.push('ERR ' + e.message); }
    s.probing = true;
    await new Promise(r => setTimeout(r, 9000));
    try { await c.poll(); } catch {}
    const evs = c.events.filter(e => e.seq > cur);
    console.log('PROBEQ', key, f.which, 'replies', JSON.stringify(replies), 'msgs', evs.length);
    for (const ev of evs) console.log('PROBEQ', key, '<-', describeMsg(ev.msg));
    s.probing = false;
    await new Promise(r => setTimeout(r, 2000));
  }
  s.seq = null;
}
async function runActionQuiet(d, which, it, reply) {
  const s = st(d.id);
  const c = await mirrorConv(d, which);
  try { await c.poll(); } catch {}
  const cur = c.seq;
  await mirrorSend(d, it.via, which);
  const end = Date.now() + 15000;
  while (Date.now() < end) {
    await new Promise(r => setTimeout(r, 1200));
    try { await c.poll(); } catch {}
    for (const ev of c.events.filter(e => e.seq > cur).reverse()) {
      const m = ev.msg;
      const bi = buttonsOfMsg(m).findIndex(b => clean(b.text).includes(it.click));
      if (bi >= 0) { const r = await mirrorClick(d, m.id, bi, which); await reply('clicked btn ' + JSON.stringify(r)); return; }
      let rp = null; try { rp = richParts(m); } catch {}
      const ri = rp ? rp.items.findIndex(x => clean(x.text).includes(it.click)) : -1;
      if (ri >= 0) { const r = await mirrorClickRich(d, m.id, ri, which); await reply('clicked rich ' + JSON.stringify(r)); return; }
    }
  }
  await reply('NOT FOUND');
}

// ---------- עצירה אוטומטית: חיפוש פעיל + 3 שעות בלי מגע אדם ----------
const IDLE_MS = Number(process.env.SEARCH_IDLE_HOURS || 3) * 3600e3;
export function startAutoStop() {
  setInterval(async () => {
    for (const d of Dispatchers.all().filter(x => x.active && x.tg_session && mirrorOn(x.id))) {
      const sr = getSearch(d.id);
      if (!sr) continue;
      if (Date.now() - Math.max(lastHuman(d.id), sr.at) < IDLE_MS) continue;
      await stopOne(d, sr);
      await new Promise(r => setTimeout(r, 3000));
    }
  }, 60e3);
}

export async function stopOne(d, sr) {
  setSearch(d.id, null);
  setSetting('search_last:' + d.id, JSON.stringify(sr));
  const reply = t => sendWa(d.wa_phone, t);
  try {
    await stopSearch(d, sr.to, reply);
    const where = sr.to.length > 1 ? 'בדרייבוט ובריידר' : (sr.to[0] === 'rider' ? 'בריידר' : 'בדרייבוט');
    const opts = [
      { id: 'sr|cont', title: '🔄 המשך חיפוש', desc: sr.text },
      { id: 'sr|new', title: '🔎 חיפוש חדש', desc: '' },
      { id: 'sr|menu', title: '📋 תפריט ראשי', desc: '' },
    ];
    await sendMenu(d, `⏸️ *החיפוש נעצר אוטומטית*\n━━━━━━━━━━\n🔎 ${sr.text}\n📍 ${where}\n\n😴 לא הייתה פעילות כבר ${Math.round(IDLE_MS / 3600e3)} שעות,\nאז עצרנו את ההפצה כדי שלא תקבל נסיעות כשאתה לא זמין.\n\n👇 רוצה להמשיך?`, opts, 'מה עכשיו?');
    console.log('autostop', d.id, sr.text, sr.to.join('+'));
  } catch (e) { console.log('autostop err', d.id, e.message); }
}

// בדיקה: מה הבוטים עונים ל"פ" ול"עצור" + הודעת העצירה האוטומטית
export async function probeStop(d) {
  const s = st(d.id);
  const log = async (which, label, fn) => {
    const c = await mirrorConv(d, which); try { await c.poll(); } catch {}
    const cur = c.seq; s.probing = true;
    try { await fn(); } catch (e) { console.log('PROBES', label, 'err', e.message); }
    await new Promise(r => setTimeout(r, 9000)); try { await c.poll(); } catch {}
    for (const ev of c.events.filter(e => e.seq > cur)) console.log('PROBES', label, which, '<-', describeMsg(ev.msg));
    s.probing = false;
  };
  await log('drive', 'פ בב', () => mirrorSend(d, 'פ בב', 'drive'));
  await log('rider', 'פ בב', () => mirrorSend(d, 'פ בב', 'rider'));
  await log('drive', 'עצור', () => mirrorSend(d, 'עצור', 'drive'));
  await log('rider', 'עצור', () => mirrorSend(d, 'עצור', 'rider'));
  s.seq = null;
}

export async function probeAutoStop(d) {
  const log = [];
  const reply = async t => { log.push(t); };
  await stopOne(d, { text: 'פ בב', to: ['drive'], at: Date.now() - 4 * 3600e3 });
  for (const k of ['sr_new', 'sr_menu', 'sr_cont']) { await handleQuick(d, k, reply).catch(e => log.push('ERR ' + e.message)); console.log('PROBEA', k, JSON.stringify(log.splice(0))); await new Promise(r => setTimeout(r, 6000)); }
  await stopSearch(d, ['drive'], reply); setSearch(d.id, null);
  console.log('PROBEA stop', JSON.stringify(log));
}

// ---------- כפתור "פעולות לנסיעה" ----------
function actTrack(s, which, key, tgId) {
  s.acts = s.acts || new Map();
  const k = which + '|' + key;
  const fresh = !s.acts.has(k);
  s.acts.set(k, { which, tgId, at: Date.now() });
  if (s.acts.size > 100) s.acts.delete(s.acts.keys().next().value);
  return fresh;
}
const hashT = t => { let h = 0; for (const ch of String(t).replace(/[\d\s.,:]+/g, '')) h = (h * 31 + ch.codePointAt(0)) >>> 0; return h.toString(36); };
// רשימת הפעולות של הנסיעה — נפתחת ישר בלחיצה. כל פעולה מזוהה לפי השם שלה, כך שהיא עובדת גם אחרי שהדרייבוט עדכן את הכפתורים
async function sendActList(d, s, which, actKey, list, menuTitle, quoteId, title) {
  const items = list.map(it => ({ ...it, id: `ax|${which}|${actKey}|${hashT(it.title)}` }));
  const waId = await sendWa(d.wa_phone, `⚙️ *פעולות לנסיעה*${title ? `\n🚖 ${title}` : ''}`, items, menuTitle || 'פעולות לנסיעה', quoteId ? { quoteId } : {});
  if (waId) { s.byWa.set(waId, which); s.listByWa = s.listByWa || new Map(); s.listByWa.set(waId, items); }
  s.lastMenu = { msgId: null, n: items.length, list: items, at: Date.now() };
}
async function currentActs(d, s, which, key) {
  const t = s.acts?.get(which + '|' + key);
  if (!t) return null;
  const c = await mirrorConv(d, t.which);
  const [m] = await c.client.getMessages(c.bot, { ids: [t.tgId] });
  if (!m) return null;
  return { m, ...format({ msg: m, text: msgText(m) }, t.which) };
}
export async function handleAx(d, ax, reply) {
  const s = st(d.id);
  touch(d);
  try {
    const cur = await currentActs(d, s, ax.which, ax.key);
    if (!cur) return reply('⌛ הפעולות לנסיעה הזו כבר לא זמינות — כתוב *תפריט*');
    const it = (cur.list || []).find(x => hashT(x.title) === ax.h);
    if (!it) {
      await reply('ℹ️ הפעולה הזו כבר לא זמינה — הנה הפעולות העדכניות:');
      return sendActList(d, s, ax.which, ax.key, cur.list || [], cur.menuTitle, null, rideTitleOf(clean(msgText(cur.m))));
    }
    const ch = parseChoiceId(it.id);
    if (ch) return handleButton(d, ch.msgId, ch.idx, reply, ch.cmd || (ch.msgId == null ? it.cmd : null), ch.rich, ch.which);
  } catch (e) { await reply('❌ ' + (e.errorMessage || e.message)); }
}
export async function handleAct(d, act, reply) {
  const s = st(d.id);
  touch(d);
  try {
    const cur = await currentActs(d, s, act.which, act.key);
    if (!cur) return reply('⌛ הפעולות לנסיעה הזו כבר לא זמינות — כתוב *תפריט*');
    if (!cur.n) return reply('ℹ️ אין כרגע פעולות לנסיעה הזו');
    await sendActList(d, s, act.which, act.key, cur.list, cur.menuTitle, null, rideTitleOf(clean(msgText(cur.m))));
  } catch (e) { await reply('❌ ' + (e.errorMessage || e.message)); }
}

// ---------- רשימות נהגים -> סיכום + אקסל ----------
function bufferList(d, s, ev, which) {
  const b = s.lbuf || (s.lbuf = { which, parts: new Map() });
  b.parts.set(ev.msg.id, ev.text);
  clearTimeout(b.timer);
  b.timer = setTimeout(() => flushList(d, s).catch(e => console.log('list flush', e.message)), 20000);
}
const getLists = id => { try { return JSON.parse(getSetting('lists:' + id) || '{}'); } catch { return {}; } };
async function flushList(d, s) {
  const b = s.lbuf; s.lbuf = null;
  if (!b) return;
  let parts = [...b.parts.entries()].sort((x, y) => x[0] - y[0]).map(x => x[1]);
  // קוראים את כל הרשימה ישירות מהטלגרם (כדי שלא יחסר אף חלק)
  try {
    const ids = [...b.parts.keys()];
    const c = await mirrorConv(d, b.which);
    const got = [];
    let minId = Math.min(...ids) - 4;
    for (let i = 0; i < 10; i++) {
      const batch = (await c.client.getMessages(c.bot, { minId, limit: 100, reverse: true })).filter(Boolean);
      if (!batch.length) break;
      got.push(...batch);
      minId = Math.max(...batch.map(m => m.id));
      if (batch.length < 100) break;
    }
    const chunks = got.filter(m => !m.out && isListChunk(clean(msgText(m)))).sort((x, y) => x.id - y.id);
    console.log('list fetch', d.id, 'buffered', ids.length, 'telegram', chunks.length);
    if (chunks.length >= ids.length) parts = chunks.map(m => msgText(m));
  } catch (e) { console.log('list fetch err', e.message); }
  const list = parseList(parts);
  if (!list.records.length) { for (const t of parts) await sendWa(d.wa_phone, t); return; }
  const key = Date.now().toString(36);
  const all = getLists(d.id);
  all[key] = list;
  const keys = Object.keys(all); for (const k of keys.slice(0, Math.max(0, keys.length - 3))) delete all[k];
  setSetting('lists:' + d.id, JSON.stringify(all));
  const opts = [
    { id: `lx|${key}`, title: '📥 קובץ אקסל', desc: '' },
    { id: `lf|${key}`, title: '📄 כל הרשימה', desc: '' },
  ];
  const waId = await sendWa(d.wa_phone, listPreview(list), opts, 'הרשימה');
  if (waId) { s.byWa.set(waId, b.which); s.listByWa = s.listByWa || new Map(); s.listByWa.set(waId, opts); }
  s.lastMenu = { msgId: null, n: opts.length, list: opts, at: Date.now() };
  console.log('list summary', d.id, list.title, list.records.length);
}
export async function handleList(d, l, reply) {
  touch(d);
  const list = getLists(d.id)[l.key];
  if (!list) return reply('⌛ הרשימה כבר לא שמורה — הוצא אותה שוב מהדרייבוט');
  if (l.kind === 'x') {
    const buf = await listXlsx(list);
    const name = `${list.title.replace(/[\\/:*?"<>|]/g, '').slice(0, 40) || 'רשימה'} ${new Date().toLocaleDateString('he-IL', { timeZone: 'Asia/Jerusalem' }).replace(/\./g, '-')}.xlsx`;
    const ok = await sendWa(d.wa_phone, `📥 ${list.title} · ${list.records.length} נהגים`, [], null, { doc: { buffer: buf, fileName: name, mimetype: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' } });
    if (!ok) await reply('❌ לא הצלחתי לשלוח את הקובץ, נסה שוב');
    return;
  }
  const fmt = n => n == null ? '' : n.toLocaleString('he-IL', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const lines = list.records.map((r, i) => `${i + 1}. ${r.name || '—'} · ${r.phone} · *${fmt(r.debt)} ₪*`);
  let chunk = `📄 *${list.title}* — כל הרשימה (${list.records.length})\n`;
  for (const ln of lines) { if (chunk.length + ln.length > 3500) { await reply(chunk); chunk = ''; } chunk += ln + '\n'; }
  if (chunk) await reply(chunk + `━━━━━━━━━━\n🍓 סה״כ *${fmt(list.total)} ₪*`);
}
