import path from 'node:path';
import { seedDispatchers, Rides, getSetting, setSetting } from './db.js';

// ביטול חד-פעמי של "קיבל מיאיר" (30.11)
if (!getSetting('suffix_reset_1')) { setSetting('ride_suffix', ''); setSetting('suffix_reset_1', '1'); }
import { startServer } from './server.js';
import { startWa } from './wa.js';
import { startWa2 } from './wa-mirror.js';
import { enqueue, drain } from './flow.js';

const n = seedDispatchers(path.resolve('dispatchers.csv'));
// סדרנים שנוספו לבקשת מיכאל
import { Dispatchers as DAdd } from './db.js';
// 055-800-7408 = מספר נוסף של מיכאל (053-230-6885)
{ const m = DAdd.byWa('972532306885'); if (m && !DAdd.aliases(m.id).includes('972558007408')) { DAdd.addAlias(m.id, '972558007408'); console.log('alias added 972558007408 ->', m.name); } }
for (const [name, phone] of [['חנן סדרן', '972542234545']]) {
  if (!DAdd.byWa(phone)) { try { DAdd.add(name, phone); console.log('added dispatcher', name, phone); } catch {} }
}
if (n) console.log(`נטענו ${n} סדרנים`);

startServer();
await startWa();
startWa2().catch(e => console.log('wa2 start', e.message));

// נסיעות שחיכו בתור — ממשיכות. נסיעה שנקטעה באמצע — מסומנת לבדיקה (שלא תתועד פעמיים)
for (const r of Rides.pendingOnStart()) {
  if (r.status === 'queued') enqueue(r.id);
  else Rides.update(r.id, { status: 'failed', error: 'נקטע בהפעלה מחדש — לבדוק בדרייבוט אם תועד' });
}

process.on('unhandledRejection', e => console.error('unhandled', e));


process.on('SIGTERM', async () => {
  console.log('SIGTERM — מסיים נסיעה פעילה לפני כיבוי');
  await drain();
  process.exit(0);
});

// בדיקת מצב לכל סדרן מחובר: איזה דרייבוט, והאם יש לו היסטוריה איתו
import { checkDispatcher } from './tg.js';
import { Dispatchers as D2 } from './db.js';
setTimeout(async () => {
  for (const d of D2.all().filter(x => x.tg_session)) {
    const r = await checkDispatcher(d).catch(e => ({ err: e.message }));
    console.log('STATUS', d.id, d.name, JSON.stringify(r));
  }
}, 10000);
