// Sama dengan backend/src/lib/phone.js: nomor WhatsApp dinormalkan ke format internasional (62…).
// Dipakai untuk pratinjau di form; backend tetap memvalidasi & menormalkan ulang.

const GROUP_RE = /^\d[\d-]{4,40}@g\.us$/i;

export function normalizeWaRecipient(raw: string): string | null {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  if (/@g\.us$/i.test(s)) return GROUP_RE.test(s) ? s.toLowerCase() : null;
  const body = s.replace(/@s\.whatsapp\.net$/i, '');
  if (/[a-z]/i.test(body)) return null;
  const intl = body.startsWith('+');
  let d = body.replace(/\D/g, '');
  if (d.startsWith('00')) d = d.slice(2);
  else if (d.startsWith('0')) d = `62${d.slice(1)}`;
  else if (!intl && d.startsWith('8')) d = `62${d}`;
  if (d.startsWith('0') || d.length < 10 || d.length > 15) return null;
  return d;
}

export function parseWaRecipients(input: string | string[]): { valid: string[]; invalid: string[] } {
  const items = Array.isArray(input) ? input : String(input ?? '').split(/[,;\n]+/);
  const valid: string[] = [];
  const invalid: string[] = [];
  for (const raw of items.map((v) => v.trim()).filter(Boolean)) {
    const n = normalizeWaRecipient(raw);
    if (!n) invalid.push(raw);
    else if (!valid.includes(n)) valid.push(n);
  }
  return { valid, invalid };
}

/** 6281234567890 -> +62 812-3456-7890 (tampilan saja). */
export function formatWaRecipient(r: string): string {
  if (r.endsWith('@g.us')) return `Grup ${r.replace(/@g\.us$/, '')}`;
  const m = /^62(\d{3})(\d{4})(\d+)$/.exec(r);
  return m ? `+62 ${m[1]}-${m[2]}-${m[3]}` : `+${r}`;
}
