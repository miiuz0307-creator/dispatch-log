import express from 'express';
import crypto from 'node:crypto';
import path from 'node:path';
import QRCode from 'qrcode';
import { Dispatchers, Rides, getSetting, setSetting } from './db.js';
import { wa, requestPairing, logoutWa, listGroups } from './wa.js';
import { loginSendCode, loginResend, loginVerify, logout, dropClient, hasPendingLogin, qrStart, qrStatus, qrPassword } from './tg.js';

function tgErr(e) {
  const m = e.errorMessage || e.message || '';
  const fw = m.match(/FLOOD_WAIT_(\d+)/) || (e.seconds ? [0, e.seconds] : null);
  if (fw || /FLOOD/.test(m)) {
    const sec = Number(fw?.[1] || 0);
    const when = sec > 3600 ? `${Math.ceil(sec / 3600)} שעות` : `${Math.max(1, Math.ceil(sec / 60))} דקות`;
    return `טלגרם חסם זמנית שליחת קודים למספר הזה כי היו יותר מדי ניסיונות. אפשר לנסות שוב בעוד ${when}.\nאם כבר קיבלת קוד בטלגרם — לחץ "כבר יש לי קוד".`;
  }
  if (m === 'PHONE_NUMBER_INVALID') return 'מספר טלפון לא תקין';
  if (m === 'PHONE_NUMBER_BANNED') return 'המספר הזה חסום בטלגרם';
  if (m === 'SEND_CODE_UNAVAILABLE') return 'אין עוד דרך לשלוח קוד — נסה שוב מאוחר יותר';
  return m;
}
import { logs, enqueue } from './flow.js';
import { wa2, requestPairing2, requestQr2, logoutWa2 } from './wa-mirror.js';
import { inviteAll, inviteUnconnected } from './mirror.js';

const PASSWORD = process.env.ADMIN_PASSWORD || 'admin8080';
const TOKEN = crypto.createHash('sha256').update('dl:' + PASSWORD).digest('hex');
const PUB = path.resolve('public');

import { shortGet } from './short.js';
export function startServer() {
  const app = express();
  app.use(express.json());

  const auth = (req, res, next) => {
    const c = (req.headers.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith('dl='));
    if (c && c.slice(3) === TOKEN) return next();
    res.status(401).json({ error: 'נדרשת כניסה' });
  };

  app.get('/', (_, res) => res.sendFile(path.join(PUB, 'admin.html')));
  app.get('/c/:token', (_, res) => res.sendFile(path.join(PUB, 'connect.html')));
  // קישור קצר לדף תשלום / אפליקציה של בוט
  app.get('/p/:id', (req, res) => { const u = shortGet(req.params.id); if (!u) return res.status(404).send('הקישור פג תוקף — לחץ שוב על הכפתור בוואטסאפ'); res.redirect(u); });
  app.get('/health', (_, res) => res.json({ ok: true, wa: wa.status }));

  app.post('/api/login', (req, res) => {
    if (req.body?.password !== PASSWORD) return res.status(401).json({ error: 'סיסמה שגויה' });
    res.setHeader('Set-Cookie', `dl=${TOKEN}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000`);
    res.json({ ok: true });
  });

  // ----- מצב כללי -----
  app.get('/api/status', auth, async (_, res) => {
    res.json({
      wa: { status: wa.status, me: wa.me, pairingCode: wa.pairingCode, qr: wa.qr ? await QRCode.toDataURL(wa.qr) : null },
      group: { id: getSetting('group_jid'), name: getSetting('group_name') },
      suffix: getSetting('ride_suffix') ?? process.env.RIDE_SUFFIX ?? '',
      deleteOnDone: getSetting('delete_on_done', '1') === '1',
    });
  });
  app.post('/api/wa2/ui', auth, (req, res) => { setSetting('mirror_ui', ['buttons', 'poll', 'numbers'].includes(req.body.mode) ? req.body.mode : 'buttons'); res.json({ ok: true }); });
  app.get('/api/wa2', auth, async (_, res) => res.json({ ui: getSetting('mirror_ui') || 'buttons', status: wa2.status, me: wa2.me, pairingCode: wa2.pairingCode, qr: wa2.qr ? await QRCode.toDataURL(wa2.qr) : null }));
  app.post('/api/wa2/pair', auth, async (req, res) => { await requestPairing2(req.body.phone); res.json({ ok: true }); });
  app.post('/api/wa2/qr', auth, async (_, res) => { await requestQr2(); res.json({ ok: true }); });
  app.post('/api/wa2/logout', auth, async (_, res) => { await logoutWa2(); res.json({ ok: true }); });
  let inviting = false;
  app.post('/api/wa2/invite', auth, async (_, res) => {
    if (wa2.status !== 'open') return res.status(400).json({ error: 'המספר של הדרייבוט בוואטסאפ לא מחובר' });
    if (inviting) return res.status(400).json({ error: 'כבר שולח' });
    inviting = true; inviteAll().then(r => console.log('mirror invite', r)).finally(() => { inviting = false; });
    res.json({ ok: true });
  });
  app.post('/api/wa2/invite-unconnected', auth, async (_, res) => {
    if (wa2.status !== 'open') return res.status(400).json({ error: 'המספר של הדרייבוט בוואטסאפ לא מחובר' });
    if (inviting) return res.status(400).json({ error: 'כבר שולח' });
    inviting = true; inviteUnconnected().then(r => console.log('connect links sent', r)).finally(() => { inviting = false; });
    res.json({ ok: true });
  });
  app.post('/api/wa/pair', auth, async (req, res) => { await requestPairing(req.body.phone); res.json({ ok: true }); });
  app.post('/api/wa/logout', auth, async (_, res) => { await logoutWa(); res.json({ ok: true }); });
  app.get('/api/groups', auth, async (_, res) => res.json(await listGroups()));
  app.post('/api/group', auth, (req, res) => {
    setSetting('group_jid', req.body.id); setSetting('group_name', req.body.name || '');
    res.json({ ok: true });
  });

  app.post('/api/delete-on-done', auth, (req, res) => { setSetting('delete_on_done', req.body.on ? '1' : '0'); res.json({ ok: true }); });
  app.post('/api/suffix', auth, (req, res) => { setSetting('ride_suffix', String(req.body.suffix || '').trim()); res.json({ ok: true }); });

  // ----- סדרנים -----
  app.get('/api/dispatchers', auth, (_, res) => {
    res.json(Dispatchers.all().map(d => ({
      id: d.id, name: d.name, wa_phone: d.wa_phone, active: !!d.active,
      tg: !!d.tg_session, tg_name: d.tg_name, tg_phone: d.tg_phone, tg_bot: d.tg_bot, token: d.token, aliases: Dispatchers.aliases(d.id),
    })));
  });
  app.post('/api/dispatchers', auth, (req, res) => {
    try { Dispatchers.add(req.body.name, req.body.wa_phone); res.json({ ok: true }); }
    catch { res.status(400).json({ error: 'המספר כבר קיים' }); }
  });
  app.post('/api/dispatchers/:id/active', auth, async (req, res) => {
    const id = Number(req.params.id);
    Dispatchers.update(id, { active: req.body.active ? 1 : 0 });
    if (!req.body.active) await logout(id); // סדרן שעזב — מנתקים גם את הטלגרם
    res.json({ ok: true });
  });
  app.post('/api/dispatchers/:id/alias', auth, (req, res) => {
    const id = Number(req.params.id);
    if (req.body.remove) Dispatchers.removeAlias(req.body.phone); else Dispatchers.addAlias(id, req.body.phone);
    res.json({ ok: true });
  });
  app.post('/api/dispatchers/:id/bot', auth, (req, res) => {
    const id = Number(req.params.id);
    const b = String(req.body.bot || '').replace(/^@/, '').trim() || null;
    Dispatchers.update(id, { tg_bot: b }); dropClient(id); res.json({ ok: true });
  });
  app.post('/api/dispatchers/:id/tg-logout', auth, async (req, res) => { await logout(Number(req.params.id)); res.json({ ok: true }); });
  app.delete('/api/dispatchers/:id', auth, async (req, res) => {
    const id = Number(req.params.id); await logout(id); Dispatchers.remove(id); res.json({ ok: true });
  });

  // ----- נסיעות -----
  app.get('/api/rides', auth, (_, res) => res.json(Rides.recent(200)));
  app.post('/api/rides/:id/retry', auth, (req, res) => {
    const r = Rides.byId(Number(req.params.id));
    if (!r || !r.dispatcher_id) return res.status(400).json({ error: 'לא ניתן' });
    Rides.update(r.id, { status: 'queued', error: null }); enqueue(r.id); res.json({ ok: true });
  });
  app.get('/api/logs', auth, (_, res) => res.json(logs.slice(-200)));

  // ----- חיבור טלגרם של סדרן (דף אישי) -----
  const byTok = (req, res) => {
    const d = Dispatchers.byToken(req.params.token);
    if (!d) { res.status(404).json({ error: 'קישור לא תקין' }); return null; }
    if (!d.active) { res.status(403).json({ error: 'אין הרשאה' }); return null; }
    return d;
  };
  app.get('/api/c/:token', (req, res) => {
    const d = byTok(req, res); if (!d) return;
    res.json({ name: d.name, wa_phone: d.wa_phone, connected: !!d.tg_session, tg_name: d.tg_name, pending: hasPendingLogin(d.id) });
  });
  app.post('/api/c/:token/code', async (req, res) => {
    const d = byTok(req, res); if (!d) return;
    try { res.json(await loginSendCode(d.id, req.body.phone || d.wa_phone)); }
    catch (e) { console.log('sendCode err', d.id, e.errorMessage || e.message); res.status(400).json({ error: tgErr(e), pending: hasPendingLogin(d.id) }); }
  });
  app.post('/api/c/:token/resend', async (req, res) => {
    const d = byTok(req, res); if (!d) return;
    try { res.json(await loginResend(d.id)); }
    catch (e) { res.status(400).json({ error: tgErr(e) }); }
  });
  app.post('/api/c/:token/qr', async (req, res) => {
    const d = byTok(req, res); if (!d) return;
    try { const st = await qrStart(d.id); res.json({ ...st, qr: st.url ? await QRCode.toDataURL(st.url, { margin: 1, width: 280 }) : null }); }
    catch (e) { res.status(400).json({ error: e.errorMessage || e.message }); }
  });
  app.get('/api/c/:token/qr', async (req, res) => {
    const d = byTok(req, res); if (!d) return;
    const st = qrStatus(d.id);
    res.json({ ...st, qr: st.url ? await QRCode.toDataURL(st.url, { margin: 1, width: 280 }) : null });
  });
  app.post('/api/c/:token/qr/password', (req, res) => {
    const d = byTok(req, res); if (!d) return;
    try { res.json(qrPassword(d.id, String(req.body.password || ''))); } catch (e) { res.status(400).json({ error: e.message }); }
  });
  app.post('/api/c/:token/verify', async (req, res) => {
    const d = byTok(req, res); if (!d) return;
    try { res.json(await loginVerify(d.id, req.body.code, req.body.password)); }
    catch (e) { res.status(400).json({ error: e.message }); }
  });

  app.use(express.static(PUB));
  const port = Number(process.env.PORT || 3000);
  app.listen(port, () => console.log('admin on', port));
}
