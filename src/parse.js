// פענוח הודעת נסיעה מקבוצת "מי קיבל"
// מבנה: שורות טקסט (מסלול/מחיר/כתובת), טלפון לקוח (הראשון), טלפון נהג (האחרון), ואופציונלי "לחייב 50"

// ישראלי (05x / 972) או בינלאומי (+1 718-555-1234, +44 ..., 001...)
const PHONE_RE = /(?:\+?972[\s-]?|(?<!\d)0)(?:[57]\d(?:[\s-]?\d){7}|[2-489](?:[\s-]?\d){7})(?!\d)|(?:\+|(?<!\d)00)(?!972)[1-9][\d\s\-().]{6,18}\d|(?<![\d+])(?:1[\s\-.]?)?\(?[2-9]\d{2}\)?[\s\-.]?[2-9]\d{2}[\s\-.]?\d{4}(?!\d)/g;

export function normalizePhone(raw) {
  const r = String(raw).trim();
  const intl = r.startsWith('+') ? r.slice(1) : r.startsWith('00') ? r.slice(2) : null;
  if (intl !== null && !intl.replace(/\D/g, '').startsWith('972')) return '+' + intl.replace(/\D/g, '');
  let d = r.replace(/\D/g, '');
  // מספר אמריקאי בלי +1: (718) 555-1234 / 718-555-1234 / 1 718 555 1234
  if (!r.startsWith('0') && /^[2-9]\d{9}$/.test(d)) return '+1' + d;
  if (/^1[2-9]\d{9}$/.test(d) && !r.startsWith('0')) return '+' + d;
  if (d.startsWith('972')) d = '0' + d.slice(3);
  if (!d.startsWith('0')) d = '0' + d;
  return d;
}

export function isValidIsraeliPhone(p) {
  if (/^\+[1-9]\d{7,14}$/.test(p)) return true; // מספר בינלאומי (למשל אמריקאי)
  return /^05\d{8}$/.test(p) || /^0[2-489]\d{7}$/.test(p) || /^07\d{8}$/.test(p);
}

// "לחייב 50" / "לחייב: 50" / "לחייב 50ש"
export function parseChargeOverride(text) {
  const m = String(text).match(/לחייב\s*:?\s*(\d{1,4})/);
  return m ? Number(m[1]) : null;
}

// מחיר מפורש בטקסט: 220ש, 180₪, 150 ש"ח, 200 שקל
const PRICE_RE = /(\d{2,4})\s*(?:ש["״']?ח|שקל|₪|ש(?![א-ת]))/;

export function parseRide(raw) {
  const text = String(raw || '').replace(/‏|‎/g, '');
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);

  const phones = [];
  const textLines = [];
  let override = null;
  let driverMarked = null;   // טלפון שסומן ב"ק" (קיבל) = הנהג
  let markNext = false;      // שורה "ק" לבד — הטלפון הבא הוא של הנהג
  const RE_K = /^(?:ק|ק'|ק׳|ק:|ק\.|קיבל|קיבל:)$/;

  for (const line of lines) {
    const ov = parseChargeOverride(line);
    if (ov !== null) { override = ov; continue; }
    if (RE_K.test(line.replace(/\s+/g, ''))) { markNext = true; continue; }
    const found = line.match(PHONE_RE) || [];
    const valid = found.map(normalizePhone).filter(isValidIsraeliPhone);
    valid.forEach(p => phones.push(p));
    const restRaw = valid.length ? line.replace(PHONE_RE, '').trim() : line;
    const restIsK = valid.length && RE_K.test(restRaw.replace(/[\s\-+.,|]/g, ''));
    if (valid.length && (markNext || restIsK)) { driverMarked = valid[valid.length - 1]; markNext = false; }
    // שורה שהיא רק טלפון/ים (או "ק" + טלפון) — לא חלק מהטקסט
    const rest = restRaw.replace(/[\s\-+.,|]/g, '');
    if (!valid.length || (rest.length > 0 && !restIsK)) {
      if (restRaw) textLines.push(restRaw);
    }
  }
  // "ק" שנשאר בסוף שורת טקסט (למשל "קיבלת מיאיר ק") — מורידים
  if (textLines.length) textLines[textLines.length - 1] = textLines[textLines.length - 1].replace(/\s+ק['׳:.]?$/, '').trim();

  const rideText = textLines.join('\n');
  const pm = rideText.match(PRICE_RE);
  // "00" לבד = נסיעה בלי חיוב (מחיר 0)
  const zero = /(?<![\d:.])00(?![\d:.])/.test(rideText);
  const textPrice = pm ? Number(pm[1]) : zero ? 0 : null;
  // כל המספרים בטקסט (לבדיקה אם המחיר שהבוט זיהה הוא חד-משמעי)
  // מספר שבא אחרי מילת כתובת (רחוב 600, בניין 3) לא נחשב מחיר אפשרי — מסומן כ-NaN
  // שעות (17:45) לא נחשבות מספרים במחיר
  // וגם "15 דק", "3 נוסעים", "2 מזוודות" — לא מחיר
  const noTimes = rideText.replace(/\b\d{1,2}[:.]\d{2}\b/g, ' ')
    .replace(/\d+\s*(?:דק(?:ות|ה|'|׳)?|ד['׳]|נוסעים|נוסע|מקומות|מזוודות|מזוודה|ילדים|כסא(?:ות)?)(?![א-ת])/g, ' ');
  const numbers = [...noTimes.matchAll(/(\S+\s*)?(\d+)/g)].map(m =>
    /(רחוב|רח['׳]?|מס['׳]?|מספר|בית|בניין|קומה|דירה|כניסה)\s*$/.test(m[1] || '') ? NaN : Number(m[2]));

  const result = {
    rideText,
    customerPhone: phones.length >= 2 ? (phones.find(p => p !== driverMarked) || phones[0]) : null,
    driverPhone: phones.length >= 2 ? (driverMarked || phones[phones.length - 1]) : null,
    phonesCount: phones.length,
    override,
    textPrice,
    numbers,
  };
  result.error = !phones.length ? 'no_phones'
    : phones.length < 2 ? 'missing_phone'
    : !rideText ? 'missing_text'
    : null;
  return result;
}

// המחיר שצריך לחייב — מפורש בלבד. null = לא ידוע
export function desiredPrice(p) {
  if (p.override !== null && p.override !== undefined) return p.override;
  return p.textPrice;
}

// האם אפשר לסמוך על המחיר שהבוט זיהה כשאין מחיר מפורש:
// רק אם זה המספר היחיד בטקסט
export function botPriceIsSafe(p, botPrice) {
  if (botPrice == null) return false;
  const uniq = [...new Set(p.numbers)];
  if (uniq.length === 1) return uniq[0] === botPrice;
  // כמה מספרים: בטוח רק אם המחיר שהבוט זיהה מופיע, הוא לפחות 30, וכל השאר קטנים מ-30 (דקות / נוסעים וכו')
  return botPrice >= 30 && uniq.includes(botPrice) && uniq.every(n => n === botPrice || n < 30);
}

// פיצול הודעה עם כמה נסיעות: כל נסיעה = שורות טקסט, טלפון לקוח, טלפון נהג (ואופציונלי "לחייב X").
// נסיעה חדשה מתחילה בשורת טקסט שמגיעה אחרי שכבר נאספו 2 טלפונים.
export function splitRides(raw) {
  const lines = String(raw || '').replace(/‏|‎/g, '').split(/\r?\n/);
  const rides = [];
  let cur = [], phones = 0;
  const flush = () => { if (cur.some(l => l.trim())) rides.push(cur.join('\n').trim()); cur = []; phones = 0; };
  for (const line of lines) {
    const t = line.trim();
    if (!t) { cur.push(line); continue; }
    const n = (t.match(PHONE_RE) || []).map(normalizePhone).filter(isValidIsraeliPhone).length;
    const isCharge = parseChargeOverride(t) !== null;
    const textOnly = n === 0 && !isCharge && !/^[-–—_=*.•\s]+$/.test(t);
    if (textOnly && phones >= 2) flush();
    if (/^[-–—_=*.•\s]+$/.test(t)) { if (phones >= 2) flush(); continue; } // קו מפריד
    cur.push(line);
    phones += n;
  }
  flush();
  return rides;
}
