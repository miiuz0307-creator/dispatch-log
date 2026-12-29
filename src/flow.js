// התהליך: הודעה מוואטסאפ -> תיעוד בדרייבוט מהחשבון של הסדרן
import { Rides, Dispatchers, getSetting, setSetting } from './db.js';

// שורה קבועה שמתווספת מתחת לטקסט של כל נסיעה (למשל "קיבל מיאיר")
export const rideSuffix = () => (getSetting('ride_suffix') ?? process.env.RIDE_SUFFIX ?? '').trim();
import { openConversation, hasButton, buttonTexts, diagnose, human, dropClient, logout, detectDrivebot } from './tg.js';
import { parseRide, desiredPrice, botPriceIsSafe } from './parse.js';

const FIX_TIMEOUT = Number(process.env.FIX_TIMEOUT_MIN || 10) * 60 * 1000;

let notify = { react: async () => {}, reply: async () => null, remove: async () => {} };
export function setNotifier(n) { notify = n; }

const queues = new Map();      // dispatcherId -> promise chain
const waitingFix = new Map();  // rideId -> resolve(price)
export const logs = [];        // יומן קצר לדף הניהול
function log(rideId, line) {
  const l = `${new Date().toLocaleTimeString('he-IL', { timeZone: 'Asia/Jerusalem' })} #${rideId} ${line}`;
  logs.push(l); if (logs.length > 500) logs.shift();
  console.log(l);
}

export function enqueue(rideId) {
  const ride = Rides.byId(rideId);
  const key = ride.dispatcher_id;
  const prev = queues.get(key) || Promise.resolve();
  const next = prev.then(() => runRide(rideId)).catch(() => {});
  queues.set(key, next);
  return next;
}

// תיקון מחיר שהגיע מהקבוצה ("לחייב 50")
export function provideFix(rideId, price) {
  const r = waitingFix.get(rideId);
  if (r) { r(price); return true; }
  return false;
}

const RE_CLOSE = /סגירת\s*(ה)?נסיעה/;
const RE_NOCHARGE = /ללא\s*חיוב|בלי\s*חיוב/;

// מחיר 0 ("00"): לוחצים "המשך ללא חיוב" אם יש, אחרת שולחים 0
async function applyZero(conv, pe) {
  if (hasButton(pe, RE_NOCHARGE)) { await conv.click(pe, t => RE_NOCHARGE.test(t), 'המשך ללא חיוב'); return; }
  await conv.send('0');
  const e = await conv.waitFor(x => hasButton(x, RE_PRICE_BTN) || hasButton(x, RE_NOCHARGE) || RE_DONE.test(x.text), 'מחיר 0');
  if (RE_DONE.test(e.text) && !hasButton(e, RE_PRICE_BTN)) return;
  if (hasButton(e, RE_NOCHARGE)) return conv.click(e, t => RE_NOCHARGE.test(t), 'המשך ללא חיוב');
  const ok = buttonTexts(e).find(t => RE_PRICE_BTN.test(t) && /\b0\b/.test(t));
  if (!ok) { const err = new Error('הבוט לא קיבל נסיעה בלי חיוב'); err.botText = e.text + '\n[כפתורים: ' + buttonTexts(e).join(' | ') + ']'; throw err; }
  await conv.click(e, t => t === ok, 'אישור מחיר 0');
}
const RE_PRICE_BTN = /המחיר/;
const RE_DONE = /נשלח|נמכר|מזהה חיוב/;

async function checkBatch(batchId) {
  if (!batchId || getSetting('batch_done:' + batchId)) return;
  const rows = Rides.batch(batchId);
  if (rows.some(r => ['queued', 'running', 'awaiting_price'].includes(r.status))) return;
  setSetting('batch_done:' + batchId, '1');
  const done = rows.filter(r => r.status === 'done').length;
  const failed = rows.filter(r => r.status !== 'done');
  await notify.react(rows[0], failed.length ? '⚠️' : '✅');
  if (!failed.length) { await notify.remove(rows[0]); return; } // הכל תועד — מוחקים את הרשימה, בלי סיכום
  await notify.reply(rows[0], `🏁 סיום הרשימה: ${done} מתוך ${rows.length} תועדו.` +
    (failed.length ? `\n❌ לא תועדו: ${failed.map(r => r.batch_idx).join(', ')} — לתיקון השב על הודעת השגיאה של כל אחת (*לחייב X* או *שוב*)` : ''));
}

async function runRide(rideId) {
  try { await runRideInner(rideId); }
  finally { const r = Rides.byId(rideId); if (r?.batch_id) await checkBatch(r.batch_id).catch(() => {}); }
}

// כיבוי מסודר (עדכון גרסה): לא מתחילים נסיעות חדשות, מחכים שהנוכחית תסתיים
let shuttingDown = false;
let activeRides = 0;
export const busyDispatchers = new Set(); // סדרנים שהמערכת מתעדת להם עכשיו נסיעה מהקבוצה
export async function drain(maxMs = 50000) {
  shuttingDown = true;
  const start = Date.now();
  while (activeRides > 0 && Date.now() - start < maxMs) await new Promise(r => setTimeout(r, 500));
}

async function runRideInner(rideId) {
  if (shuttingDown) return; // נשאר בתור — ימשיך אחרי ההפעלה מחדש
  const ride = Rides.byId(rideId);
  if (!ride || !['queued'].includes(ride.status)) return;
  activeRides++;
  busyDispatchers.add(ride.dispatcher_id);
  try { await runRideBody(rideId, ride); } finally { activeRides--; busyDispatchers.delete(ride.dispatcher_id); }
}

async function runRideBody(rideId, ride) {
  const d = Dispatchers.byId(ride.dispatcher_id);
  const L = line => log(rideId, line);
  Rides.update(rideId, { status: 'running', error: null });
  const inBatch = !!ride.batch_id;
  const tag = inBatch ? `נסיעה ${ride.batch_idx} (${(ride.ride_text || '').split('\n')[0].slice(0, 35)}): ` : '';
  const react = (r, e) => inBatch ? null : notify.react(r, e);
  if (inBatch) await human(2000, 4000);
  await react(ride, '⏳');

  const p = parseRide(ride.raw);
  try {
    if (!d || !d.active) throw new Error('הסדרן חסום');
    const conv = await openConversation(d, L);

    // 0. אם נשארה בבוט פעולה פתוחה (מחכה לטקסט וכו') — מבטלים אותה קודם
    const last = await conv.lastBotMessage();
    if (last && hasButton(last, /^\s*ביטול\s*$/)) {
      await conv.click(last, t => /^\s*ביטול\s*$/.test(t), 'ביטול פעולה פתוחה');
      await conv.waitAny('ביטול', 8000).catch(() => {});
    } else if (last && /לביטול שלח:?\s*ביטול/.test(last.text)) {
      await conv.send('ביטול');
      await conv.waitAny('ביטול', 8000).catch(() => {});
    } else if (last && /לתיקון המחיר|מה מחיר הנסיעה/.test(last.text)) {
      throw new Error('בדרייבוט שלך יש נסיעה קודמת שמחכה לאישור מחיר. קודם סיים אותה (השב *לחייב X* על הודעת השגיאה שלה, או לחץ על המחיר בדרייבוט), ואז השב כאן *שוב*');
    }

    // 1. פתיחת פרסום נסיעה
    await conv.send('נ');
    const e1 = await conv.waitFor(e => /לפרסום|הטקסט|מתבצע מהדרייבוט|מהדרייבוט סדרן/.test(e.text), 'פתיחת נסיעה');
    if (/מתבצע מהדרייבוט|מהדרייבוט סדרן/.test(e1.text) && !/לפרסום:/.test(e1.text)) {
      // זה דרייבוט "לייט" (לנהגים) — עוברים לדרייבוט הסדרן של אותו חשבון ומנסים שוב
      const urlBot = (e1.msg?.replyMarkup?.rows || []).flatMap(r => r.buttons || []).map(b => String(b.url || '')).map(u => (u.match(/t\.me\/([A-Za-z0-9_]+bot)/i) || [])[1]).find(Boolean);
      const bad = JSON.parse(getSetting('bad_bots:' + d.id) || '[]');
      bad.push(d.tg_bot || conv.c.bot.username);
      setSetting('bad_bots:' + d.id, JSON.stringify([...new Set(bad)]));
      const next = urlBot && !bad.includes(urlBot) ? urlBot : await detectDrivebot(conv.c.client, bad);
      if (next && !ride._retried) {
        Dispatchers.update(d.id, { tg_bot: next }); dropClient(d.id);
        L(`הבוט @${bad[bad.length - 1]} לא מפרסם — עובר ל-@${next}`);
        Rides.update(rideId, { status: 'queued', error: null });
        return runRideBody(rideId, { ...Rides.byId(rideId), _retried: true });
      }
      throw new Error('הדרייבוט שבחשבון שלך לא מאפשר פרסום נסיעות (דרייבוט לנהגים). צריך להתחבר עם החשבון שיש בו "דרייבוט סדרן"');
    }
    const rideNo = (e1.text.match(/(\d{6,})/) || [])[1] || null;
    if (rideNo) Rides.update(rideId, { tg_ride_no: rideNo });

    // 2. טקסט הנסיעה
    const suffix = rideSuffix();
    await conv.send(suffix && !p.rideText.includes(suffix) ? `${p.rideText}\n${suffix}` : p.rideText);
    await conv.waitAny('אחרי טקסט הנסיעה');

    // 3. טלפון לקוח
    await conv.send(p.customerPhone);
    const card = await conv.waitFor(e => hasButton(e, RE_CLOSE), 'כרטיס הנסיעה');

    // 4. סגירת הנסיעה
    await conv.click(card, t => RE_CLOSE.test(t), 'סגירת הנסיעה');
    await conv.waitFor(e => /טלפון.*נהג|הנהג/.test(e.text), 'בקשת טלפון נהג');

    // 5. טלפון נהג
    await conv.send(p.driverPhone);
    let pe = await conv.waitFor(e => /מחיר/.test(e.text) || RE_DONE.test(e.text), 'בדיקת מחיר');

    if (!RE_DONE.test(pe.text) || /מה מחיר|לתיקון המחיר/.test(pe.text)) {
      // 6. מחיר
      const botPrice = Number((pe.text.match(/שזוהה\s*:?\s*(\d+)/) || [])[1]) || null;
      let want = desiredPrice(p);
      if (want == null && botPriceIsSafe(p, botPrice) && hasButton(pe, RE_PRICE_BTN)) want = botPrice;

      if (want == null) {
        // לא בטוחים במחיר — מבקשים מהסדרן
        Rides.update(rideId, { status: 'awaiting_price' });
        const msgId = await notify.reply(ride,
          `${tag}⚠️ לא זוהה מחיר${botPrice ? ` (הבוט זיהה ${botPrice})` : ''}.\nהשב על ההודעה הזאת: *לחייב X*\n(תוך ${FIX_TIMEOUT / 60000} דקות)`);
        if (msgId) Rides.update(rideId, { error_msg_id: msgId });
        await react(ride, '❓');
        L(`מחכה לתיקון מחיר (הבוט זיהה ${botPrice})`);
        want = await new Promise(resolve => {
          waitingFix.set(rideId, resolve);
          setTimeout(() => resolve(null), FIX_TIMEOUT);
        });
        waitingFix.delete(rideId);
        if (want == null) { const er = new Error('לא התקבל מחיר בזמן — הנסיעה נשארה פתוחה בדרייבוט (בשלב המחיר). השב על ההודעה *לחייב X* כדי לסיים אותה'); er.priceTimeout = true; throw er; }
        Rides.update(rideId, { status: 'running' });
      }

      if (want === 0) {
        await applyZero(conv, pe);
      } else if (botPrice === want && hasButton(pe, RE_PRICE_BTN)) {
        await conv.click(pe, t => RE_PRICE_BTN.test(t), 'אישור מחיר');
      } else {
        await conv.send(String(want));
        pe = await conv.waitFor(e => hasButton(e, RE_PRICE_BTN) || RE_DONE.test(e.text), 'עדכון מחיר');
        if (!RE_DONE.test(pe.text) || hasButton(pe, RE_PRICE_BTN)) {
          const ok = buttonTexts(pe).find(t => RE_PRICE_BTN.test(t) && t.includes(String(want)));
          if (!ok) { const err = new Error(`הבוט לא קיבל את המחיר ${want}`); err.botText = pe.text; throw err; }
          await conv.click(pe, t => t === ok, 'אישור מחיר');
        }
      }
      Rides.update(rideId, { price: want });
      pe = await conv.waitFor(e => RE_DONE.test(e.text), 'אישור תיעוד');
    }

    const chargeId = (pe.text.match(/מזהה חיוב\s*:?\s*(\d+)/) || [])[1] || null;
    Rides.update(rideId, { status: 'done', charge_id: chargeId });
    L(`✅ תועד${chargeId ? ` (חיוב ${chargeId})` : ''}`);
    await react(ride, '✅');
    if (!inBatch) { await human(1500, 2500); await notify.remove(Rides.byId(rideId)); }
    else if (getSetting('batch_done:' + ride.batch_id)) {
      // נסיעה מרשימה שתוקנה אחרי הסיכום — מוחקים את הודעת השגיאה שלה
      const r = Rides.byId(rideId);
      if (r.error_msg_id) { const k = JSON.parse(r.wa_key); await notify.remove({ ...r, wa_key: JSON.stringify({ remoteJid: k.remoteJid, id: r.error_msg_id, fromMe: true }), error_msg_id: null }); }
    }
  } catch (e) {
    waitingFix.delete(rideId);
    const raw = e.errorMessage || e.message || '';
    if (/BOT_ACCESS_RESTRICTED/.test(raw) && d) {
      diagnose(d).catch(() => {});
      // אולי הסדרן עובד עם דרייבוט אחר — מאפסים ומזהים מחדש, ומנסים פעם אחת נוספת
      if (!ride._retried) {
        const old = d.tg_bot;
        Dispatchers.update(d.id, { tg_bot: null });
        dropClient(d.id);
        const fresh = Dispatchers.byId(d.id);
        try { await openConversation(fresh, () => {}); } catch {}
        const now = Dispatchers.byId(d.id).tg_bot;
        if (now && now !== old) {
          L(`דרייבוט הוחלף ל-@${now} — מנסה שוב`);
          Rides.update(rideId, { status: 'queued', error: null });
          ride._retried = true;
          return runRideBody(rideId, { ...Rides.byId(rideId), _retried: true });
        }
      }
    }
    // החיבור לטלגרם נפל באמצע — מתחברים מחדש ומנסים עוד פעם אחת, בלי להטריד את הסדרן
    if (/disconnected|Not connected|connection closed|reconnect timeout|TIMEOUT/i.test(raw) && d && !ride._retriedConn) {
      L('החיבור לטלגרם נפל — מתחבר מחדש ומנסה שוב');
      await new Promise(r => setTimeout(r, 3000));
      Rides.update(rideId, { status: 'queued', error: null });
      return runRideBody(rideId, { ...Rides.byId(rideId), _retried: ride._retried, _retriedConn: true });
    }
    const dead = /USER_DEACTIVATED|deleted by the user|AUTH_KEY_UNREGISTERED|SESSION_REVOKED|SESSION_EXPIRED/i.test(raw + ' ' + (e.message || ''));
    if (dead && d) {
      // החיבור לטלגרם כבר לא תקף (החשבון נמחק / הסשן נותק מהטלפון) — מנקים ושולחים קישור להתחבר מחדש
      e.message = 'החיבור לטלגרם שלך כבר לא תקף (החשבון נמחק או שהחיבור נותק מהטלפון). שלחתי לך בפרטי קישור להתחבר מחדש';
      await logout(d.id).catch(() => {});
      await notify.dm?.(d, `שלום ${d.name},\nהחיבור של הטלגרם שלך למערכת התנתק, ולכן הנסיעות לא תועדו.\nהתחבר מחדש עם החשבון שבו אתה עובד בדרייבוט:\n${(process.env.PUBLIC_URL || '').replace(/\/$/, '')}/c/${d.token}`);
    } else if (/BOT_ACCESS_RESTRICTED/.test(raw) && d && !Dispatchers.byId(d.id)?.tg_bot) {
      // חובר חשבון טלגרם בלי דרייבוט — מנתקים ושולחים לו קישור להתחבר עם החשבון הנכון
      e.message = 'בחשבון הטלגרם שחיברת אין דרייבוט — כנראה חיברת חשבון אחר. ניתקתי אותו ושלחתי לך בפרטי קישור להתחבר עם החשבון שבו אתה עובד בדרייבוט';
      await logout(d.id).catch(() => {});
      await notify.dm?.(d, `שלום ${d.name},\nחשבון הטלגרם שחיברת למערכת הוא לא החשבון שבו אתה עובד בדרייבוט, ולכן הנסיעות לא תועדו.\nהתחבר מחדש עם החשבון הנכון (זה שיש בו את הצ׳אט "דרייבוט"):\n${(process.env.PUBLIC_URL || '').replace(/\/$/, '')}/c/${d.token}`);
    }
    else if (/BOT_ACCESS_RESTRICTED/.test(raw)) e.message = 'לחשבון הטלגרם שלך אין גישה לדרייבוט (הבוט פתוח רק למשתמשים מאושרים)';
    else if (/USER_IS_BLOCKED|YOU_BLOCKED_USER/.test(raw)) e.message = 'הדרייבוט חסום בחשבון הטלגרם שלך';
    else if (/FLOOD_WAIT/.test(raw)) e.message = 'טלגרם ביקש להאט — נסה שוב בעוד כמה דקות';
    const detail = e.botText ? `\nהבוט כתב: ${e.botText.slice(0, 300)}` : '';
    Rides.update(rideId, { status: 'failed', error: e.message + detail });
    L(`❌ ${e.message}${detail.replace(/\n/g, ' ')}`);
    await react(ride, '❌');
    const msgId = await notify.reply(ride, e.priceTimeout ? `⏰ ${tag}${e.message}` : `❌ ${tag}לא תועד: ${e.message}\nלתיקון: השב על ההודעה *לחייב X* או *שוב*`);
    if (msgId) Rides.update(rideId, { error_msg_id: msgId });
  }
}

// מקבל הודעת ריפליי מהקבוצה על נסיעה קיימת
// השלמת נסיעה שנתקעה בשלב המחיר: שולחים את המחיר לדרייבוט ומאשרים
async function finishPrice(rideId, price) {
  const ride = Rides.byId(rideId);
  const d = Dispatchers.byId(ride.dispatcher_id);
  const L = line => log(rideId, line);
  Rides.update(rideId, { status: 'running', error: null });
  try {
    const conv = await openConversation(d, L);
    const last = await conv.lastBotMessage();
    if (!last || !/לתיקון המחיר|מה מחיר הנסיעה|מחיר הנסיעה שזוהה/.test(last.text)) throw new Error('הנסיעה כבר לא מחכה למחיר בדרייבוט — יש לבדוק ידנית');
    const botPrice = Number((last.text.match(/שזוהה\s*:?\s*(\d+)/) || [])[1]) || null;
    let pe = last;
    if (price === 0) await applyZero(conv, last);
    else if (botPrice === price && hasButton(last, RE_PRICE_BTN)) await conv.click(last, t => RE_PRICE_BTN.test(t), 'אישור מחיר');
    else {
      await conv.send(String(price));
      pe = await conv.waitFor(e => hasButton(e, RE_PRICE_BTN) || RE_DONE.test(e.text), 'עדכון מחיר');
      if (!RE_DONE.test(pe.text) || hasButton(pe, RE_PRICE_BTN)) {
        const ok = buttonTexts(pe).find(t => RE_PRICE_BTN.test(t) && t.includes(String(price)));
        if (!ok) throw new Error(`הבוט לא קיבל את המחיר ${price}`);
        await conv.click(pe, t => t === ok, 'אישור מחיר');
      }
    }
    pe = await conv.waitFor(e => RE_DONE.test(e.text), 'אישור תיעוד');
    const chargeId = (pe.text.match(/מזהה חיוב\s*:?\s*(\d+)/) || [])[1] || null;
    Rides.update(rideId, { status: 'done', price, charge_id: chargeId });
    L(`✅ תועד אחרי תיקון מחיר (${price})`);
    await notify.react(ride, '✅');
    await human(1500, 2500); await notify.remove(Rides.byId(rideId));
  } catch (e) {
    Rides.update(rideId, { status: 'failed', error: e.message });
    L(`❌ ${e.message}`);
    await notify.reply(ride, `❌ לא תועד: ${e.message}`);
  }
}

export function handleReply(ride, text) {
  const m = text.match(/לחייב\s*:?\s*(\d{1,4})/);
  if (ride.status === 'failed' && m && /לא התקבל מחיר בזמן/.test(ride.error || '')) {
    const key = ride.dispatcher_id;
    const prev = queues.get(key) || Promise.resolve();
    queues.set(key, prev.then(() => finishPrice(ride.id, Number(m[1]))).catch(() => {}));
    return true;
  }
  if (ride.status === 'awaiting_price' && m) return provideFix(ride.id, Number(m[1]));
  if (ride.status === 'failed' && (m || /^\s*שוב\s*$/.test(text))) {
    const raw = m ? `${ride.raw.replace(/לחייב\s*:?\s*\d+/g, '')}\nלחייב ${m[1]}` : ride.raw;
    Rides.update(ride.id, { status: 'queued', raw, error: null });
    enqueue(ride.id);
    return true;
  }
  return false;
}
