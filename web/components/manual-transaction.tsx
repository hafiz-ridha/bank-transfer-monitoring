'use client';
// Transfer masuk yang DIINPUT MANUAL (notifikasi bank tidak terbaca HP): badge sumber + form input.
// Bila notifikasi HP untuk transfer yang sama masuk belakangan, server menempelkannya ke transaksi manual
// (tidak dobel) atau menahannya sebagai "kemungkinan duplikat" untuk diputuskan admin.
import Link from 'next/link';
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Badge, Callout, Modal, Spinner } from '@/components/ui';
import { ApiError, api, errorMessage } from '@/lib/api';
import { dateTime, getDisplayTimezone, nowZonedInput, parseIntInput, rupiah, zonedInputToIso } from '@/lib/format';
import { useApi } from '@/lib/hooks';
import { MATCH_STATUS } from '@/lib/labels';
import { routes } from '@/lib/routes';
import type { BankSource, ListResponse, SimilarTransaction, Transaction } from '@/lib/types';

type EntryInfo = Pick<Transaction, 'entry_source' | 'confirmed_at' | 'possible_duplicate_of' | 'possible_duplicate_code' | 'created_by_email'>;

/** Badge sumber transaksi: input manual (menunggu / terkonfirmasi HP) dan transaksi HP yang ditahan. */
export function EntrySourceBadge({ t, sm }: { t: Partial<EntryInfo>; sm?: boolean }) {
  if (t.possible_duplicate_of) {
    return (
      <Badge tone="orange" sm={sm} title={`Mungkin transfer yang sama dengan input manual ${t.possible_duplicate_code ?? ''}. Admin perlu memutuskan.`}>
        ⚠ Kemungkinan duplikat
      </Badge>
    );
  }
  if (t.entry_source !== 'MANUAL') return null;
  if (t.confirmed_at) {
    return <Badge tone="teal" sm={sm} title={`Input manual, dikonfirmasi notifikasi HP pada ${dateTime(t.confirmed_at)}`}>✎ Manual · terkonfirmasi HP</Badge>;
  }
  return <Badge tone="purple" sm={sm} title={`Diinput manual${t.created_by_email ? ` oleh ${t.created_by_email}` : ''}; notifikasi HP belum masuk`}>✎ Input manual</Badge>;
}

interface FormState {
  bank_source_id: string;
  amount: string;
  time: string;
  sender_name: string;
  reference_number: string;
  reason: string;
}

const REASONS = [
  'HP monitoring mati / tidak terhubung saat transfer masuk',
  'Notifikasi bank tidak muncul / terhapus di HP',
  'Transfer terlihat di mutasi rekening, tidak ada notifikasi',
];

export function ManualTransactionModal({ onClose, onCreated }: {
  onClose: () => void;
  onCreated: (r: { id: string; transaction_code: string }) => void | Promise<void>;
}) {
  const banks = useApi<ListResponse<BankSource>>('/bank-sources');
  const sources = useMemo(() => (banks.data?.data ?? []).filter((b) => b.is_active), [banks.data]);
  const [f, setF] = useState<FormState>(() => ({ bank_source_id: '', amount: '', time: nowZonedInput(), sender_name: '', reference_number: '', reason: '' }));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [existingRef, setExistingRef] = useState<string | null>(null);
  const [similar, setSimilar] = useState<SimilarTransaction[] | null>(null);
  const feedbackRef = useRef<HTMLDivElement>(null);
  // Peringatan / error ada di bawah form: gulir supaya langsung terlihat.
  useEffect(() => {
    if (similar || err) feedbackRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }, [similar, err]);
  const set = <K extends keyof FormState>(k: K, v: FormState[K]) => {
    setF((x) => ({ ...x, [k]: v }));
    // Data berubah: peringatan transaksi mirip harus dicek ulang.
    if (k === 'bank_source_id' || k === 'amount' || k === 'time') setSimilar(null);
  };

  const sourceId = f.bank_source_id || (sources.length === 1 ? sources[0].id : '');
  const amount = parseIntInput(f.amount);
  const iso = zonedInputToIso(f.time);

  const submit = async (e?: FormEvent) => {
    e?.preventDefault();
    setErr(null);
    setExistingRef(null);
    if (!sourceId) return setErr('Pilih rekening tujuan transfer');
    if (!amount) return setErr('Isi nominal transfer');
    if (!iso) return setErr('Isi waktu transfer');
    if (f.sender_name.trim().length < 2) return setErr('Isi nama pengirim sesuai mutasi rekening');
    if (f.reason.trim().length < 5) return setErr('Isi alasan input manual (min. 5 karakter)');
    setBusy(true);
    try {
      const r = await api.post<{ id: string; transaction_code: string }>('/transactions/manual', {
        bank_source_id: sourceId,
        amount,
        transaction_time: iso,
        sender_name: f.sender_name.trim(),
        reference_number: f.reference_number.trim() || null,
        reason: f.reason.trim(),
        confirm_duplicate: similar !== null,
      });
      await onCreated(r);
      onClose();
    } catch (e2) {
      const d = e2 instanceof ApiError ? (e2.details as { code?: string; similar?: SimilarTransaction[]; transaction_code?: string } | undefined) : undefined;
      if (d?.code === 'POSSIBLE_DUPLICATE' && d.similar) setSimilar(d.similar);
      else {
        if (d?.code === 'REFERENCE_EXISTS' && d.transaction_code) setExistingRef(d.transaction_code);
        setErr(errorMessage(e2));
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      size="lg"
      title="Input manual transfer masuk"
      onClose={() => { if (!busy) onClose(); }}
      closeOnBackdrop={!busy}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={busy}>Batal</button>
          <button type="submit" form="manual-trx-form" className={similar ? 'btn danger' : 'btn primary'} disabled={busy}>
            {busy && <Spinner sm />} {similar ? 'Tetap simpan (transfer berbeda)' : 'Simpan transaksi'}
          </button>
        </>
      }
    >
      <form id="manual-trx-form" className="stack" onSubmit={submit}>
        <Callout kind="info">
          Untuk transfer yang <b>sudah pasti masuk</b> (cek mutasi rekening / m-banking) tetapi notifikasinya tidak terbaca HP.
          Transaksi diproses seperti biasa: dicocokkan ke order POS, tampil di API POS, dikirim ke WhatsApp, dan menambah saldo.
          Bila notifikasinya masuk belakangan, otomatis <b>ditempelkan</b> ke transaksi ini (tidak tercatat dua kali).
        </Callout>
        <div className="grid grid-2" style={{ gap: 12 }}>
          <div className="field">
            <label htmlFor="mt-source">Rekening tujuan</label>
            <select id="mt-source" className="select" value={sourceId} onChange={(e) => set('bank_source_id', e.target.value)}>
              <option value="">{banks.loading && !banks.data ? 'Memuat…' : 'Pilih rekening'}</option>
              {sources.map((b) => <option key={b.id} value={b.id}>{b.bank_code} · {b.account_alias}</option>)}
            </select>
          </div>
          <div className="field">
            <label htmlFor="mt-amount">Nominal (Rp)</label>
            <input id="mt-amount" className="input num" inputMode="numeric" placeholder="150000" value={f.amount} onChange={(e) => set('amount', e.target.value)} autoFocus />
            {amount ? <span className="help">{rupiah(amount)}</span> : null}
          </div>
          <div className="field">
            <label htmlFor="mt-time">Waktu transfer</label>
            <input id="mt-time" type="datetime-local" className="input" value={f.time} onChange={(e) => set('time', e.target.value)} />
            <span className="help">Sesuai mutasi rekening · zona waktu {getDisplayTimezone()}</span>
          </div>
          <div className="field">
            <label htmlFor="mt-sender">Nama pengirim</label>
            <input id="mt-sender" className="input" maxLength={200} placeholder="BUDI SANTOSO" value={f.sender_name} onChange={(e) => set('sender_name', e.target.value)} />
          </div>
          <div className="field">
            <label htmlFor="mt-ref">No. referensi <span className="faint">(opsional)</span></label>
            <input id="mt-ref" className="input mono" maxLength={100} value={f.reference_number} onChange={(e) => set('reference_number', e.target.value)} />
            <span className="help">Bila ada di mutasi: membantu mengenali notifikasi yang masuk belakangan.</span>
          </div>
        </div>
        <div className="field">
          <label htmlFor="mt-reason">Alasan input manual</label>
          <textarea id="mt-reason" className="textarea" maxLength={500} value={f.reason} onChange={(e) => set('reason', e.target.value)} placeholder="Mis. HP monitoring mati pukul 10.00–11.00" />
          <div className="chips mt-1">
            {REASONS.map((r) => <button key={r} type="button" className="chip" onClick={() => set('reason', r)}>{r}</button>)}
          </div>
          <span className="help">Dicatat di audit log beserta nama admin.</span>
        </div>

        {similar && (
          <Callout kind="warn" title="Ada transaksi dengan rekening & nominal sama di sekitar waktu itu">
            <div className="mb-2">Pastikan transfer ini <b>bukan</b> salah satu di bawah (bandingkan nama pengirim & jam di mutasi). Jika sama, batalkan input ini.</div>
            <div className="table-wrap">
              <table className="table compact">
                <thead><tr><th>Kode</th><th>Waktu</th><th>Pengirim</th><th>Referensi</th><th>Sumber</th><th>Status</th></tr></thead>
                <tbody>
                  {similar.map((s) => (
                    <tr key={s.id}>
                      <td className="nowrap"><Link href={routes.transaction(s.id)} target="_blank" className="strong">{s.transaction_code}</Link></td>
                      <td className="nowrap num">{dateTime(s.at, false)}</td>
                      <td>{s.sender_name ?? <span className="faint">-</span>}</td>
                      <td className="mono small">{s.reference_number ?? '-'}</td>
                      <td>{s.entry_source === 'MANUAL' ? 'Input manual' : 'Notifikasi HP'}</td>
                      <td>{MATCH_STATUS[s.match_status]?.label ?? s.match_status}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Callout>
        )}
        {err && (
          <Callout kind="danger">
            {err}
            {existingRef && <> · <Link href={`/transactions?q=${encodeURIComponent(existingRef)}`}>Lihat {existingRef}</Link></>}
          </Callout>
        )}
        <div ref={feedbackRef} />
      </form>
    </Modal>
  );
}
