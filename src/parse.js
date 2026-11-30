// פענוח הודעת נסיעה מקבוצת "מי קיבל"
// מבנה: שורות טקסט (מסלול/מחיר/כתובת), טלפון לקוח (הראשון), טלפון נהג (האחרון), ואופציונלי "לחייב 50"

const PHONE_RE = /(?:\+?972[\s-]*|0)(?:\d[\s-]*){8,9}\d?/g;

export function normalizePhone(raw) {
  let d = String(raw).replace(/\D/g, '');
  if (d.startsWith('972')) d = '0' + d.slice(3);
  if (!d.startsWith('0')) d = '0' + d;
  return d;
}

export function isValidIsraeliPhone(p) {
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

  for (const line of lines) {
    const ov = parseChargeOverride(line);
    if (ov !== null) { override = ov; continue; }
    const found = line.match(PHONE_RE) || [];
    const valid = found.map(normalizePhone).filter(isValidIsraeliPhone);
    valid.forEach(p => phones.push(p));
    // שורה שהיא רק טלפון/ים — לא חלק מהטקסט
    const rest = line.replace(PHONE_RE, '').replace(/[\s\-+.,|]/g, '');
    if (!valid.length || rest.length > 0) {
      const clean = valid.length ? line.replace(PHONE_RE, '').trim() : line;
      if (clean) textLines.push(clean);
    }
  }

  const rideText = textLines.join('\n');
  const pm = rideText.match(PRICE_RE);
  const textPrice = pm ? Number(pm[1]) : null;
  // כל המספרים בטקסט (לבדיקה אם המחיר שהבוט זיהה הוא חד-משמעי)
  // מספר שבא אחרי מילת כתובת (רחוב 600, בניין 3) לא נחשב מחיר אפשרי — מסומן כ-NaN
  const numbers = [...rideText.matchAll(/(\S+\s*)?(\d+)/g)].map(m =>
    /(רחוב|רח['׳]?|מס['׳]?|מספר|בית|בניין|קומה|דירה|כניסה)\s*$/.test(m[1] || '') ? NaN : Number(m[2]));

  const result = {
    rideText,
    customerPhone: phones.length >= 2 ? phones[0] : null,
    driverPhone: phones.length >= 2 ? phones[phones.length - 1] : null,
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
  return uniq.length === 1 && uniq[0] === botPrice;
}
