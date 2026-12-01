// ניהול מהטלפון: פקודות בצ'אט פרטי עם הבוט "חיובים", רק ממספרי מנהל
import { db, Dispatchers, Rides, getSetting, setSetting, waIntl } from './db.js';
import { logout, dropClient } from './tg.js';
import { enqueue } from './flow.js';

const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/$/, '');
export const adminPhones = () =>
  (getSetting('admin_phones') || process.env.ADMIN_PHONES || '972532306885').split(/[,\s]+/).filter(Boolean).map(waIntl);
export const isAdmin = phone => !!phone && adminPhones().includes(waIntl(phone));

const local = p => String(p || '').replace(/^972/, '0');
const HELP = `🛠️ *ניהול מי קיבל*
━━━━━━━━━━
📊 *מצב* — מצב המערכת והיום
🚕 *היום* — נסיעות של היום לפי סדרן
❌ *נכשלו* — נסיעות שלא תועדו היום
🔁 *שוב 123* — לנסות שוב נסיעה מספר 123

👥 *מחוברים* — סדרנים שחיברו טלגרם
🔎 *חפש נועם* — חיפוש סדרן (שם או מספר)
➕ *הוסף 0501234567 שם* — סדרן חדש
🔗 *קישור 0501234567* — שולח לסדרן קישור התחברות
⛔ *חסום 0501234567* — חסימה + ניתוק טלגרם
✅ *שחרר 0501234567* — ביטול חסימה
🤖 *בוט 0501234567 drivebot_xxx_bot* — קביעת דרייבוט

📨 *שלח 0501234567 טקסט* — הודעה מהמספר של הבוט
🗑️ *מחיקה דלוק* / *מחיקה כבוי* — מחיקת הודעות אחרי תיעוד
➕ *שורה קיבל מיאיר* / *שורה כבוי* — שורה מתחת לכל נסיעה

*תפריט* — ההודעה הזאת`;

function findDispatcher(arg) {
  const digits = String(arg || '').replace(/\D/g, '');
  if (digits.length >= 9) return Dispatchers.byWa(digits);
  return null;
}

function todayRows() {
  const ilDay = d => new Date(d).toLocaleDateString('en-CA', { timeZone: 'Asia/Jerusalem' });
  const today = ilDay(Date.now());
  return db.prepare(`SELECT r.*, d.name AS dname FROM rides r LEFT JOIN dispatchers d ON d.id=r.dispatcher_id
    WHERE r.created_at > datetime('now','-36 hours') ORDER BY r.id`).all()
    .filter(r => ilDay(r.created_at.replace(' ', 'T') + 'Z') === today);
}

export async function handleAdmin(text, reply, waState, sendTo) {
  const t = text.trim();
  const [cmd, ...rest] = t.split(/\s+/);
  const arg = rest.join(' ');

  if (/^(תפריט|עזרה|menu|\?)$/i.test(cmd)) return reply(HELP);

  if (cmd === 'מצב') {
    const rows = todayRows();
    const all = Dispatchers.all();
    const q = db.prepare(`SELECT COUNT(*) c FROM rides WHERE status IN ('queued','running','awaiting_price')`).get().c;
    return reply(`📊 *מצב*
וואטסאפ: ${waState.status === 'open' ? '✅ מחובר' : '❌ ' + waState.status}${waState.isAdmin === false ? ' (⚠️ לא מנהל בקבוצה)' : ''}
קבוצה: ${getSetting('group_name') || '—'}
סדרנים מחוברים לטלגרם: ${all.filter(d => d.tg_session).length} / ${all.length}
בתור עכשיו: ${q}
━━━━━━━━━━
היום: ✅ ${rows.filter(r => r.status === 'done').length} תועדו · ❌ ${rows.filter(r => ['failed', 'rejected'].includes(r.status)).length} נכשלו
מחיקה אחרי תיעוד: ${getSetting('delete_on_done', '1') === '1' ? 'דלוק' : 'כבוי'}
שורה לכל נסיעה: ${getSetting('ride_suffix') || 'אין'}`);
  }

  if (cmd === 'היום') {
    const rows = todayRows().filter(r => r.status === 'done');
    if (!rows.length) return reply('היום עוד לא תועדו נסיעות.');
    const by = {};
    rows.forEach(r => { const k = r.dname || local(r.sender_phone); by[k] = (by[k] || { n: 0, sum: 0 }); by[k].n++; by[k].sum += r.price || 0; });
    const lines = Object.entries(by).sort((a, b) => b[1].n - a[1].n).map(([k, v]) => `• ${k}: ${v.n} נסיעות${v.sum ? ` (${v.sum}₪)` : ''}`);
    return reply(`🚕 *היום — ${rows.length} נסיעות תועדו*\n${lines.join('\n')}`);
  }

  if (cmd === 'נכשלו') {
    const rows = todayRows().filter(r => ['failed', 'rejected'].includes(r.status)).slice(-25);
    if (!rows.length) return reply('✅ אין נסיעות שנכשלו היום.');
    return reply(`❌ *נכשלו היום*\n` + rows.map(r =>
      `*${r.id}* · ${r.dname || local(r.sender_phone)} · ${(r.ride_text || '').split('\n')[0].slice(0, 30)}\n   ${(r.error || '').split('\n')[0].slice(0, 80)}`).join('\n') +
      `\n\nלנסות שוב: *שוב 123*`);
  }

  if (cmd === 'שוב') {
    const r = Rides.byId(Number(arg));
    if (!r) return reply('לא מצאתי נסיעה במספר הזה.');
    if (!r.dispatcher_id) return reply('לנסיעה הזאת אין סדרן — אי אפשר לנסות שוב.');
    if (r.status === 'done') return reply('הנסיעה הזאת כבר תועדה ✅');
    Rides.update(r.id, { status: 'queued', error: null }); enqueue(r.id);
    return reply(`🔁 נסיעה ${r.id} חזרה לתור.`);
  }

  if (cmd === 'מחוברים') {
    const list = Dispatchers.all().filter(d => d.tg_session);
    if (!list.length) return reply('עוד אין סדרנים מחוברים.');
    return reply(`👥 *מחוברים (${list.length})*\n` + list.map(d => `• ${d.name} · ${local(d.wa_phone)}${d.active ? '' : ' ⛔'}${d.tg_bot ? `\n   🤖 @${d.tg_bot}` : ''}`).join('\n'));
  }

  if (cmd === 'חפש') {
    if (!arg) return reply('כתוב: *חפש שם* או *חפש מספר*');
    const digits = arg.replace(/\D/g, '');
    const list = Dispatchers.all().filter(d => d.name.includes(arg) || (digits.length >= 4 && local(d.wa_phone).includes(digits))).slice(0, 15);
    if (!list.length) return reply('לא נמצא סדרן.');
    return reply(list.map(d => `• *${d.name}* · ${local(d.wa_phone)}\n   ${d.active ? (d.tg_session ? '✅ טלגרם מחובר' : '⚪ טלגרם לא מחובר') : '⛔ חסום'}${d.tg_bot ? ` · 🤖 @${d.tg_bot}` : ''}`).join('\n'));
  }

  if (cmd === 'הוסף') {
    const m = arg.match(/^([+\d\s-]{9,})\s+(.+)$/);
    if (!m) return reply('כתוב: *הוסף 0501234567 שם הסדרן*');
    try { Dispatchers.add(m[2], m[1]); } catch { return reply('המספר הזה כבר קיים ברשימה.'); }
    return reply(`➕ נוסף: ${m[2]} · ${local(waIntl(m[1]))}\nלשלוח לו קישור: *קישור ${local(waIntl(m[1]))}*`);
  }

  if (cmd === 'קישור') {
    const d = findDispatcher(arg);
    if (!d) return reply('לא מצאתי סדרן עם המספר הזה. להוספה: *הוסף 0501234567 שם*');
    if (!d.active) return reply('הסדרן חסום. קודם: *שחרר ' + local(d.wa_phone) + '*');
    const link = `${PUBLIC_URL}/c/${d.token}`;
    const ok = await sendTo(d.wa_phone, `שלום ${d.name},\nלחיבור הטלגרם שלך לתיעוד נסיעות 8080:\n${link}\n\nחשוב: להתחבר עם המספר של הטלגרם שבו אתה עובד בדרייבוט.`);
    return reply(ok ? `🔗 נשלח קישור ל${d.name}.` : `לא הצלחתי לשלוח. הקישור:\n${link}`);
  }

  if (cmd === 'חסום' || cmd === 'שחרר') {
    const d = findDispatcher(arg);
    if (!d) return reply('לא מצאתי סדרן עם המספר הזה.');
    if (cmd === 'חסום') { Dispatchers.update(d.id, { active: 0 }); await logout(d.id); return reply(`⛔ ${d.name} חסום, והטלגרם שלו נותק.`); }
    Dispatchers.update(d.id, { active: 1 });
    return reply(`✅ ${d.name} משוחרר. כדי לתעד הוא צריך להתחבר מחדש: *קישור ${local(d.wa_phone)}*`);
  }

  if (cmd === 'בוט') {
    const [ph, bot] = rest;
    const d = findDispatcher(ph);
    if (!d) return reply('כתוב: *בוט 0501234567 drivebot_xxxx_bot* (או *בוט 0501234567 אוטומטי*)');
    const b = !bot || bot === 'אוטומטי' ? null : bot.replace(/^@/, '');
    Dispatchers.update(d.id, { tg_bot: b }); dropClient(d.id);
    return reply(`🤖 ${d.name}: ${b ? '@' + b : 'זיהוי אוטומטי'}`);
  }

  if (cmd === 'שלח') {
    const m = arg.match(/^([+\d\s-]{9,}?)\s+([\s\S]+)$/);
    if (!m) return reply('כתוב: *שלח 0501234567 טקסט ההודעה*');
    const ok = await sendTo(waIntl(m[1]), m[2]);
    return reply(ok ? `📨 נשלח ל-${local(waIntl(m[1]))}` : 'לא הצלחתי לשלוח.');
  }

  if (cmd === 'מחיקה') {
    const on = /דלוק|פעיל|כן|on/i.test(arg);
    const off = /כבוי|לא|off/i.test(arg);
    if (!on && !off) return reply('כתוב: *מחיקה דלוק* או *מחיקה כבוי*');
    setSetting('delete_on_done', on ? '1' : '0');
    return reply(`🗑️ מחיקת הודעות אחרי תיעוד: ${on ? 'דלוק' : 'כבוי'}`);
  }

  if (cmd === 'שורה') {
    if (!arg) return reply(`שורה נוכחית: ${getSetting('ride_suffix') || 'אין'}\nלשינוי: *שורה טקסט* · לביטול: *שורה כבוי*`);
    const v = /^(כבוי|אין|בטל)$/.test(arg) ? '' : arg;
    setSetting('ride_suffix', v);
    return reply(v ? `➕ מעכשיו מתחת לכל נסיעה: "${v}"` : '➕ בוטל — בלי שורה נוספת.');
  }

  return reply('לא הבנתי. כתוב *תפריט* לרשימת הפקודות.');
}
