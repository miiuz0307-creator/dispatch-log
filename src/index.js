import path from 'node:path';
import { seedDispatchers, Rides, getSetting, setSetting } from './db.js';

// ביטול חד-פעמי של "קיבל מיאיר" (30.11)
if (!getSetting('suffix_reset_1')) { setSetting('ride_suffix', ''); setSetting('suffix_reset_1', '1'); }
import { startServer } from './server.js';
import { startWa } from './wa.js';
import { enqueue, drain } from './flow.js';

const n = seedDispatchers(path.resolve('dispatchers.csv'));
if (n) console.log(`נטענו ${n} סדרנים`);

startServer();
await startWa();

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
