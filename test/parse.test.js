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
