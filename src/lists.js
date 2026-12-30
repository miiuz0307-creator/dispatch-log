// רשימות נהגים מהדרייבוט (ניהול חיובים: רשימה שחורה, חובות וכו')
// הדרייבוט שולח רשימה ארוכה בהרבה הודעות — מאחדים להודעה אחת + ייצוא לאקסל
import ExcelJS from 'exceljs';

export const isListChunk = raw => /טלפון נהג:|סה״כ החוב:|סה"כ החוב:/.test(raw);

const clean = t => String(t || '').replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '');

export function parseList(parts) {
  const full = clean(parts.join('\n'));
  const blocks = full.split(/━{4,}/);
  const header = [];
  const records = [];
  for (const b of blocks) {
    const name = (b.match(/שם:\s*(.+)/) || [])[1];
    const phone = (b.match(/טלפון[^:\n]*:\s*([+\d-]+)/) || [])[1];
    const debt = (b.match(/החוב:\s*([\d.,]+)/) || [])[1];
    if (!phone && !debt) {
      if (!records.length) header.push(...b.split('\n').map(l => l.trim()).filter(Boolean));
      continue;
    }
    let ph = (phone || '').replace(/[^\d+]/g, '');
    if (/^5\d{8}$/.test(ph)) ph = '0' + ph;
    records.push({
      name: name && !/^none$/i.test(name.trim()) ? name.trim() : '',
      phone: ph,
      debt: debt ? Number(debt.replace(/,/g, '')) : null,
    });
  }
  // מחיקת כפילויות (רשומה שנחתכה בין שתי הודעות)
  const seen = new Set();
  const uniq = records.filter(r => { const k = r.phone + '|' + r.debt; if (seen.has(k)) return false; seen.add(k); return true; });
  const title = (header.find(l => /\S/.test(l)) || 'רשימת נהגים').replace(/^[^\p{L}]+/u, '').replace(/\*/g, '').trim();
  return { title, header, records: uniq, total: uniq.reduce((a, r) => a + (r.debt || 0), 0) };
}

export async function listXlsx(list) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('רשימה', { views: [{ rightToLeft: true, state: 'frozen', ySplit: 2 }] });
  ws.columns = [{ width: 6 }, { width: 28 }, { width: 16 }, { width: 14 }];
  ws.mergeCells('A1:D1');
  ws.getCell('A1').value = `${list.title} — ${new Date().toLocaleDateString('he-IL', { timeZone: 'Asia/Jerusalem' })}`;
  ws.getCell('A1').font = { bold: true, size: 14 };
  ws.getCell('A1').alignment = { horizontal: 'right' };
  const head = ws.addRow(['#', 'שם', 'טלפון נהג', 'סה״כ חוב (₪)']);
  head.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  head.eachCell(c => { c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1F4E78' } }; c.alignment = { horizontal: 'center' }; });
  list.records.forEach((r, i) => {
    const row = ws.addRow([i + 1, r.name || '—', r.phone, r.debt]);
    row.getCell(4).numFmt = '#,##0.00';
    row.getCell(3).alignment = { horizontal: 'left' };
  });
  const sum = ws.addRow(['', 'סה״כ', `${list.records.length} נהגים`, { formula: `SUM(D3:D${list.records.length + 2})`, result: list.total }]);
  sum.font = { bold: true };
  sum.getCell(4).numFmt = '#,##0.00';
  ws.autoFilter = { from: 'A2', to: `D${list.records.length + 2}` };
  return Buffer.from(await wb.xlsx.writeBuffer());
}

export function listPreview(list, max = 15) {
  const fmt = n => n == null ? '' : n.toLocaleString('he-IL', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const lines = list.records.slice(0, max).map((r, i) => `${i + 1}. ${r.name || '—'} · ${r.phone} · *${fmt(r.debt)} ₪*`);
  return `📋 *${list.title}*\n` +
    (list.header.slice(1).join('\n') ? list.header.slice(1).join('\n') + '\n' : '') +
    `━━━━━━━━━━\n👥 *${list.records.length}* נהגים · 🍓 סה״כ *${fmt(list.total)} ₪*\n━━━━━━━━━━\n` +
    lines.join('\n') + (list.records.length > max ? `\n… ועוד ${list.records.length - max}` : '');
}
