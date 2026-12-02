// Nomor tujuan WhatsApp: dinormalkan otomatis ke format internasional tanpa "+" (mis. 6281234567890).
// ID grup WhatsApp (…@g.us) diterima apa adanya.

const GROUP_RE = /^\d[\d-]{4,40}@g\.us$/i;

/**
 * 0812-3456-7890 / +62 812 3456 7890 / 812… / 0062… / 62…@s.whatsapp.net -> 6281234567890.
 * Nomor dengan kode negara lain ditulis dengan "+" (mis. +60 12…) atau langsung 6012….
 * Hasil null bila tidak valid.
 */
export function normalizeWaRecipient(raw) {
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

/** Memecah teks "0812…, 0813…" (koma, titik koma, atau baris baru) / array menjadi daftar unik. */
export function parseWaRecipients(input) {
  const items = Array.isArray(input) ? input : String(input ?? '').split(/[,;\n]+/);
  const valid = [];
  const invalid = [];
  for (const raw of items.map((v) => String(v).trim()).filter(Boolean)) {
    const n = normalizeWaRecipient(raw);
    if (!n) invalid.push(raw);
    else if (!valid.includes(n)) valid.push(n);
  }
  return { valid, invalid };
}

export const toJid = (recipient) => (recipient.includes('@') ? recipient : `${recipient}@s.whatsapp.net`);

export const isWaGroup = (recipient) => recipient.endsWith('@g.us');
