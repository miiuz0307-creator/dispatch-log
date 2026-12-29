// "מראה": הדרייבוט של כל סדרן — בצ'אט פרטי בוואטסאפ עם הבוט.
// הודעות הדרייבוט מגיעות לוואטסאפ (עם כפתורים ממוספרים), ומה שהסדרן כותב/בוחר עובר לדרייבוט מהחשבון שלו.
import { Dispatchers, getSetting, setSetting } from './db.js';
import { mirrorConv, mirrorSend, mirrorClick, mirrorClickRich, richParts, buttonsOfMsg, msgText } from './tg.js';
import { busyDispatchers } from './flow.js';

let sendWa = async () => null; // (phone, text) => waMsgId
export function setMirrorSender(fn) { sendWa = fn; }

const state = new Map(); // dispatcherId -> { seq, lastMenu: {msgId, n}, byWa: Map(waId -> msgId), lastText: Map(msgId -> text), active }
const st = id => {
  if (!state.has(id)) state.set(id, { seq: null, lastMenu: null, byWa: new Map(), lastText: new Map(), lastActive: 0 });
  return state.get(id);
};

export const mirrorOn = id => getSetting('mirror:' + id) === '1';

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
    const id = await sendWa(d.wa_phone, `שלום ${d.name} 👋\n✅ *הדרייבוט שלך עכשיו גם בוואטסאפ*\nכל מה שתכתוב כאן עובר לדרייבוט שלך בטלגרם, והתשובות שלו מגיעות לכאן.\nכפתורים — השב במספר. לכיבוי: *עצור*`);
    if (id) n++;
    await new Promise(r => setTimeout(r, 4000 + Math.random() * 3000));
  }
  return { sent: n, total: list.length };
}

const clean = t => String(t || '').replace(/[\u200e\u200f]/g, '').replace(/\n{3,}/g, '\n\n').trim();

function format(ev) {
  const btns = buttonsOfMsg(ev.msg);
  const mode = getSetting('mirror_ui') || 'buttons';
  // הודעה עשירה עם כפתורים בתוכה — משתמשים במבנה האמיתי שלה
  let rp = null;
  try { rp = richParts(ev.msg); } catch (e) { console.log('richParts', e.message); }
  if (rp) {
    const list = rp.items.map((it, i) => ({ id: `r|${ev.msg.id}|${i}`, title: clean(it.text).replace(/\s*\|\s*/, ' ').trim() || String(i + 1), desc: clean(it.desc), msgId: ev.msg.id,
      cmd: (it.text.match(/\|\s*([א-ת]{1,4})\s*[•·]/) || [])[1] }));
    btns.forEach((b, i) => {
      const t = clean(b.text);
      if (list.some(x => x.title.replace(/\s/g, '') === t.replace(/\s*\|\s*/, ' ').trim().replace(/\s/g, ''))) return;
      list.push({ id: `b|${ev.msg.id}|${i}`, title: t.replace(/\s*\|\s*/, ' ').trim(), desc: '', msgId: ev.msg.id });
    });
    let out = `🤖 *דרייבוט*\n${rp.header.map(clean).join('\n\n').trim() || '(הודעה)'}`;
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
    return { id: `b|${ev.msg.id}|${i}`, title: m ? `${m[1]} ${m[2]} • ${m[3]}`.trim() : (t || String(i + 1)), desc: it?.desc || '', cmd: m?.[2], msgId: ev.msg.id };
  });
  for (const it of items) {
    if (!it.cmd) continue; // פריט בלי פקודה (הגדרות סדרן) — אין מה לשלוח
    if (list.some(x => x.cmd === it.cmd)) continue;
    list.push({ id: `c|${it.cmd}`, title: `${it.emoji} ${it.cmd} • ${it.label}`.trim(), desc: it.desc, cmd: it.cmd, msgId: ev.msg.id });
  }

  let out = `🤖 *דרייבוט*\n${headText || '(הודעה)'}`;
  if (list.length && mode !== 'buttons') {
    out += '\n━━━━━━━━━━\n' + list.map((b, i) => `*${i + 1}* ${b.title}${b.desc ? `\n     _${b.desc}_` : ''}`).join('\n');
    if (mode === 'numbers') out += '\n\n↩️ השב במספר כדי ללחוץ';
  }
  return { text: out, n: list.length, list };
}

// לחיצה על כפתור / בחירה בסקר בוואטסאפ
export async function handleButton(d, msgId, idx, reply, cmd, rich) {
  if (cmd) return handlePrivate(d, cmd, null, reply); // פקודת טקסט (נ, נק, ס...) — נשלחת לדרייבוט
  st(d.id).lastActive = Date.now();
  if (busyDispatchers.has(d.id)) return reply('⏳ רגע — המערכת מתעדת עכשיו נסיעה שלך מהקבוצה. נסה שוב בעוד חצי דקה');
  try {
    const r = rich ? await mirrorClickRich(d, msgId, idx) : await mirrorClick(d, msgId, idx);
    if (r?.alert) await reply('💬 ' + r.alert);
    if (r?.url) await reply('🔗 ' + r.url);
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

async function forward(d, s, ev) {
  dumpRich(ev.msg);
  const prev = s.lastText.get(ev.msg.id);
  const txt = clean(ev.text);
  const btnSig = buttonsOfMsg(ev.msg).map(b => b.text).join('|');
  const sig = txt + '#' + btnSig;
  if (prev === sig) return; // עריכה בלי שינוי אמיתי
  s.lastText.set(ev.msg.id, sig);
  if (s.lastText.size > 300) s.lastText.delete(s.lastText.keys().next().value);
  const { text, n, list, menuTitle } = format(ev);
  const waId = await sendWa(d.wa_phone, (prev ? '✏️ ' : '') + text, list, menuTitle);
  if (waId) { s.byWa.set(waId, ev.msg.id); if (s.byWa.size > 300) s.byWa.delete(s.byWa.keys().next().value); }
  if (n) s.lastMenu = { msgId: ev.msg.id, n, list };
  if (waId && n) { s.listByWa = s.listByWa || new Map(); s.listByWa.set(waId, list); if (s.listByWa.size > 300) s.listByWa.delete(s.listByWa.keys().next().value); }
}

async function pollOne(d) {
  const s = st(d.id);
  const c = await mirrorConv(d);
  await c.poll();
  if (s.seq === null || busyDispatchers.has(d.id)) { s.seq = c.seq; return; } // בזמן תיעוד אוטומטי — לא מעבירים
  const evs = c.events.filter(e => e.seq > s.seq);
  s.seq = c.seq;
  for (const ev of evs) await forward(d, s, ev);
}

let running = false;
export function startMirror() {
  setInterval(async () => {
    if (running) return;
    running = true;
    try {
      const list = Dispatchers.all().filter(d => d.active && d.tg_session && mirrorOn(d.id));
      for (const d of list) {
        const s = st(d.id);
        // סדרן פעיל ב-10 הדקות האחרונות — כל 3 שניות; אחרת כל ~15 שניות (בשביל התראות כמו "בקשת נסיעה חדשה")
        const fast = Date.now() - s.lastActive < 10 * 60 * 1000;
        if (!fast && (s.tick = (s.tick || 0) + 1) % 5 !== 0) continue;
        try { await pollOne(d); } catch (e) { if (!/disconnected/i.test(e.message)) console.log('mirror poll', d.id, e.message); }
      }
    } finally { running = false; }
  }, 3000);
}

// הודעה פרטית מסדרן לבוט בוואטסאפ
export async function handlePrivate(d, text, quotedWaId, reply) {
  const s = st(d.id);
  s.lastActive = Date.now();
  const t = text.trim();

  if (/^(עצור|הפסק|stop)$/i.test(t)) {
    setSetting('mirror:' + d.id, '0');
    return reply('⏸️ הדרייבוט בוואטסאפ כבוי. לחזרה כתוב *דרייבוט*');
  }
  if (!d.tg_session) return reply(connectText(d));
  if (!mirrorOn(d.id) || /^(דרייבוט|התחל|start)$/i.test(t)) {
    const first = !mirrorOn(d.id);
    setSetting('mirror:' + d.id, '1');
    s.seq = null;
    try { await pollOne(d); } catch {}
    if (first || /^(דרייבוט|התחל|start)$/i.test(t)) {
      await reply('✅ *הדרייבוט שלך מחובר לוואטסאפ*\nכל מה שתכתוב כאן עובר לדרייבוט, והתשובות שלו יגיעו לכאן.\nכפתורים — השב במספר. לכיבוי: *עצור*');
      if (/^(דרייבוט|התחל|start)$/i.test(t)) return;
    }
  }
  if (busyDispatchers.has(d.id)) return reply('⏳ רגע — המערכת מתעדת עכשיו נסיעה שלך מהקבוצה. נסה שוב בעוד חצי דקה');

  // מספר = לחיצה על כפתור (של ההודעה שעליה השבת, או של התפריט האחרון)
  const num = t.match(/^(\d{1,2})$/);
  const list = (quotedWaId && s.listByWa?.get(quotedWaId)) || s.lastMenu?.list || [];
  if (num && Number(num[1]) >= 1 && Number(num[1]) <= list.length) {
    const it = list[Number(num[1]) - 1];
    const mb = String(it.id).match(/^b\|(\d+)\|(\d+)$/);
    if (mb) return handleButton(d, Number(mb[1]), Number(mb[2]), reply);
    const mr = String(it.id).match(/^r\|(\d+)\|(\d+)$/);
    if (mr) return handleButton(d, Number(mr[1]), Number(mr[2]), reply, null, true);
    if (it.cmd) { try { await mirrorSend(d, it.cmd); } catch (e) { await reply('❌ ' + e.message); } return; }
  }
  // אחרת — הטקסט עובר כמו שהוא לדרייבוט
  try { await mirrorSend(d, t); } catch (e) { await reply('❌ לא נשלח לדרייבוט: ' + (e.errorMessage || e.message)); }
}
