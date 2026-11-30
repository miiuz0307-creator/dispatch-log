import path from 'node:path';
import { seedDispatchers, Rides } from './db.js';
import { startServer } from './server.js';
import { startWa } from './wa.js';
import { enqueue } from './flow.js';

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

// אבחון חיבורי טלגרם בהפעלה
import { Dispatchers } from './db.js';
import { diagnose } from './tg.js';
setTimeout(async () => {
  for (const d of Dispatchers.all().filter(x => x.tg_session)) await diagnose(d);
}, 8000);
