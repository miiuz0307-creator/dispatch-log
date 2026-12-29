// קישורים קצרים (בזיכרון, לשעה) — לקישורי תשלום ארוכים של טלגרם
import crypto from 'node:crypto';
const links = new Map();
const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/$/, '');
export function shorten(url) {
  if (!PUBLIC_URL) return url;
  const id = crypto.randomBytes(4).toString('base64url');
  links.set(id, { url, exp: Date.now() + 60 * 60e3 });
  for (const [k, v] of links) if (v.exp < Date.now()) links.delete(k);
  return `${PUBLIC_URL}/p/${id}`;
}
export function shortGet(id) { const v = links.get(id); return v && v.exp > Date.now() ? v.url : null; }
