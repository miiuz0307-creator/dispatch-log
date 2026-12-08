import assert from 'node:assert';
import { parseRide, desiredPrice, botPriceIsSafe } from '../src/parse.js';

const t = (name, fn) => { try { fn(); console.log('✓', name); } catch (e) { console.log('✗', name, '\n ', e.message); process.exitCode = 1; } };

t('דוגמה של מיכאל', () => {
  const p = parseRide('בב ים 220ש ללא פון\nדסלר\n0504107826\n\n0532306885');
  assert.equal(p.rideText, 'בב ים 220ש ללא פון\nדסלר');
  assert.equal(p.customerPhone, '0504107826');
  assert.equal(p.driverPhone, '0532306885');
  assert.equal(desiredPrice(p), 220);
  assert.equal(p.error, null);
});
t('פורמט בינלאומי ומקפים', () => {
  const p = parseRide('אור יהודה אשדוד 180₪ זמינים\n+972 54-831-2762\n+972 52-715-8068');
  assert.equal(p.customerPhone, '0548312762');
  assert.equal(p.driverPhone, '0527158068');
  assert.equal(desiredPrice(p), 180);
});
t('רחוב 600 בלי מחיר מפורש — לא בטוח', () => {
  const p = parseRide('בני ברק רחוב 600 לאשדוד\n0501234567\n0527654321');
  assert.equal(desiredPrice(p), null);
  assert.equal(botPriceIsSafe(p, 600), false);
});
t('לחייב 50 גובר', () => {
  const p = parseRide('בני ברק רחוב 600 לאשדוד\n0501234567\n0527654321\nלחייב 50');
  assert.equal(desiredPrice(p), 50);
  assert.ok(!p.rideText.includes('לחייב'));
});
t('מספר יחיד בלי ש — בטוח רק אם הבוט זיהה אותו', () => {
  const p = parseRide('ירושלים בב 250\n0501234567\n0527654321');
  assert.equal(desiredPrice(p), null);
  assert.equal(botPriceIsSafe(p, 250), true);
  assert.equal(botPriceIsSafe(p, 25), false);
});
t('ש"ח ושקל', () => {
  assert.equal(desiredPrice(parseRide('א ב 150 ש"ח\n0501234567\n0527654321')), 150);
  assert.equal(desiredPrice(parseRide('א ב 200 שקל\n0501234567\n0527654321')), 200);
});
t('שיחה רגילה — מתעלמים', () => assert.equal(parseRide('בוקר טוב לכולם').error, 'no_phones'));
t('טלפון אחד — שגיאה', () => assert.equal(parseRide('א ב 100ש\n0501234567').error, 'missing_phone'));
t('טלפונים באותה שורה עם הטקסט', () => {
  const p = parseRide('בב ים 220ש 0504107826\n0532306885');
  assert.equal(p.rideText, 'בב ים 220ש');
  assert.equal(p.customerPhone, '0504107826');
});

import { splitRides } from '../src/parse.js';
t('פיצול רשימה של כמה נסיעות', () => {
  const r = splitRides(`בב ים 220ש ללא פון
דסלר
0504107826

0532306885

ירושלים בב 250ש
0501111111
0522222222
לחייב 40
אשדוד תא 180₪
0503333333 0524444444`);
  assert.equal(r.length, 3);
  assert.equal(parseRide(r[0]).driverPhone, '0532306885');
  assert.equal(desiredPrice(parseRide(r[1])), 40);
  assert.equal(parseRide(r[2]).customerPhone, '0503333333');
});
t('נסיעה אחת — לא מתפצלת', () => assert.equal(splitRides('בב ים 220ש ללא פון\nדסלר\n0504107826\n\n0532306885').length, 1));
t('קו מפריד', () => assert.equal(splitRides('א ב 100ש\n0501234567\n0527654321\n-----\nג ד 200ש\n0501234568\n0527654322').length, 2));

t('ק בשורה לפני טלפון הנהג', () => {
  const p = parseRide('פ שמש 50\nקיבלת מיאיר\n0534151606\nק\n0557772193');
  assert.equal(p.rideText, 'פ שמש 50\nקיבלת מיאיר');
  assert.equal(p.customerPhone, '0534151606');
  assert.equal(p.driverPhone, '0557772193');
});
t('ק באותה שורה עם טלפון הנהג', () => {
  const p = parseRide('בב שמש 350\n0583232213\nק 0533741433');
  assert.equal(p.rideText, 'בב שמש 350');
  assert.equal(p.driverPhone, '0533741433');
  assert.equal(p.customerPhone, '0583232213');
});
t('ק צמוד למספר', () => assert.equal(parseRide('א ב 100ש\n0501234567\nק0527654321').driverPhone, '0527654321'));
t('ק בסוף שורת הטקסט', () => assert.equal(parseRide('בב שמש 350 קיבלת מיאיר ק\n0583232213\n0533741433').rideText, 'בב שמש 350 קיבלת מיאיר'));
t('פיצול רשימה עם ק', () => assert.equal(splitRides('א ב 100ש\n0501234567\nק\n0527654321\nג ד 200ש\n0501234568\nק 0527654322').length, 2));

t('שעה בהודעה לא מפריעה למחיר', () => {
  const p = parseRide('17:45\nים מעלה החמישה 150\nמלכי ישראל מיניק\n0533120915\n\n055-563-2939');
  assert.equal(botPriceIsSafe(p, 150), true);
  assert.equal(p.customerPhone, '0533120915');
  assert.equal(p.driverPhone, '0555632939');
});
t('13:45 משועע ביתר בב 250', () => assert.equal(botPriceIsSafe(parseRide('13:45 משועע\nביתר בב 250\nישמח ישראל\n0548459917\n+972 52-974-2388'), 250), true));

t('15 דק בב אלעד 160', () => assert.equal(botPriceIsSafe(parseRide('15 דק בב אלעד 160 נקו מיניק רבי עקיבא\n0501234567\n0527654321'), 160), true));
t('מספר קטן נוסף לא מפריע', () => assert.equal(botPriceIsSafe(parseRide('בב ים 220 3 נוסעים\n0501234567\n0527654321'), 220), true));
t('שני מחירים אפשריים — שואלים', () => assert.equal(botPriceIsSafe(parseRide('בב ים 220 או 250\n0501234567\n0527654321'), 220), false));
t('רחוב 600 עדיין לא', () => assert.equal(botPriceIsSafe(parseRide('בני ברק רחוב 600 לאשדוד\n0501234567\n0527654321'), 600), false));

t('נהג עם מספר אמריקאי', () => {
  const p = parseRide('ים בב 220ש\n0548459917\n+1 (718) 555-1234');
  assert.equal(p.error, null);
  assert.equal(p.customerPhone, '0548459917');
  assert.equal(p.driverPhone, '+17185551234');
});
t('אמריקאי עם מקפים', () => assert.equal(parseRide('ים בב 220ש\n0548459917\n+1 347-555-9876').driverPhone, '+13475559876'));
t('ק + אמריקאי', () => assert.equal(parseRide('ים בב 220ש\n0548459917\nק +1 347 555 9876').driverPhone, '+13475559876'));
t('ישראלי עם +972 לא נהיה בינלאומי', () => assert.equal(parseRide('א ב 100ש\n0501234567\n+972 52-974-2388').driverPhone, '0529742388'));

t('אמריקאי בלי +1', () => assert.equal(parseRide('ים בב 220ש\n0548459917\n(718) 555-1234').driverPhone, '+17185551234'));
t('אמריקאי 10 ספרות רצוף', () => assert.equal(parseRide('ים בב 220ש\n0548459917\n7185551234').driverPhone, '+17185551234'));
t('אמריקאי 1-718', () => assert.equal(parseRide('ים בב 220ש\n0548459917\n1-718-555-1234').driverPhone, '+17185551234'));
t('ישראלי רגיל לא נפגע', () => { const p = parseRide('ים בב 220ש\n0548459917\n0527654321'); assert.equal(p.customerPhone, '0548459917'); assert.equal(p.driverPhone, '0527654321'); });

t('00 = בלי חיוב', () => assert.equal(desiredPrice(parseRide('פ שמש 00\nשדרות האמוראים & נהר הירדן\n0527142983\n+972 50-812-0883')), 0));
t('100 לא נחשב 00', () => assert.equal(desiredPrice(parseRide('פ שמש 100ש\n0527142983\n0508120883')), 100));
t('שעה 14:00 לא נחשבת 00', () => assert.equal(desiredPrice(parseRide('14:00 פ שמש 50ש\n0527142983\n0508120883')), 50));
