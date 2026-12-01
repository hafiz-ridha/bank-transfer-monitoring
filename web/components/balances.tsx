'use client';
// Saldo per rekening: tabel saldo, badge rekonsiliasi, dialog penarikan / rekonsiliasi / pembatalan.
import Link from 'next/link';
import { useEffect, useState, type ReactNode } from 'react';
import { useToast } from '@/components/toast';
import { Badge, Callout, Card, ConfirmModal, DataState, Empty, Field, Pagination, Spinner, cx } from '@/components/ui';
import { api, errorMessage } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { dateTime, parseIntInput, rupiah, timeAgo } from '@/lib/format';
import { useApi, useOnDataChanged } from '@/lib/hooks';
import { routes } from '@/lib/routes';
import type {
  AccountBalance, BalanceList, Paged, Reconciliation, ReconciliationSummary, Withdrawal, WithdrawalList,
} from '@/lib/types';

export const WITHDRAWAL_CATEGORIES = ['Tarik tunai', 'Transfer keluar', 'Setor ke rekening lain', 'Biaya admin bank', 'Pembayaran supplier', 'Lainnya'];

/** Rupiah bertanda: +Rp 10.000 / −Rp 10.000 / Rp 0 */
export function signedRupiah(n: number): string {
  if (!n) return rupiah(0);
  return `${n > 0 ? '+' : '−'}${rupiah(Math.abs(n))}`;
}

export const accountLabel = (a: Pick<AccountBalance, 'bank_code' | 'account_alias' | 'account_identifier'>) =>
  `${a.bank_code} · ${a.account_alias}${a.account_identifier ? ` (${a.account_identifier})` : ''}`;

const pad = (n: number) => String(n).padStart(2, '0');
/** Nilai default <input type="datetime-local"> = sekarang (jam perangkat). */
export function nowLocalInput(): string {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
const localInputToIso = (v: string) => {
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
};

export function ReconBadge({ r, sm }: { r: ReconciliationSummary | null; sm?: boolean }) {
  if (!r) return <Badge tone="gray" sm={sm}>Belum direkonsiliasi</Badge>;
  if (r.difference === 0) return <Badge tone="green" sm={sm} dot>Sesuai</Badge>;
  if (r.adjusted) return <Badge tone="blue" sm={sm} title="Selisih sudah dibukukan sebagai penyesuaian">Disesuaikan {signedRupiah(r.difference)}</Badge>;
  return <Badge tone="orange" sm={sm} title="Selisih dicatat tanpa penyesuaian saldo">Selisih {signedRupiah(r.difference)}</Badge>;
}

/** Tabel saldo per rekening. */
export function AccountBalanceTable({ data, actions, compact }: {
  data: AccountBalance[];
  actions?: (a: AccountBalance) => ReactNode;
  compact?: boolean;
}) {
  return (
    <div className="table-wrap">
      <table className={cx('table', compact && 'compact')}>
        <thead>
          <tr>
            <th>Rekening</th>
            <th className="num">Saldo sistem</th>
            <th className="num">Masuk hari ini</th>
            <th className="num">Keluar hari ini</th>
            <th>Rekonsiliasi terakhir</th>
            {actions && <th />}
          </tr>
        </thead>
        <tbody>
          {data.map((a) => (
            <tr key={a.id}>
              <td>
                <Link href={routes.account(a.id)} className="strong">{a.bank_code} · {a.account_alias}</Link>
                {!a.is_active && <> <Badge tone="gray" sm>nonaktif</Badge></>}
                <div className="sub">
                  {[a.account_identifier && `No. …${a.account_identifier}`, a.account_holder].filter(Boolean).join(' · ') || a.bank_name}
                </div>
              </td>
              <td className={cx('num strong', a.balance < 0 && 'text-red')} style={{ fontSize: compact ? undefined : 15 }}>{rupiah(a.balance)}</td>
              <td className="num text-green">{a.incoming_today ? `+${rupiah(a.incoming_today)}` : <span className="faint">-</span>}</td>
              <td className="num text-red">{a.withdrawal_today ? `−${rupiah(a.withdrawal_today)}` : <span className="faint">-</span>}</td>
              <td>
                <ReconBadge r={a.last_reconciliation} sm />
                {a.last_reconciliation && <div className="sub" title={dateTime(a.last_reconciliation.as_of)}>{timeAgo(a.last_reconciliation.as_of)}</div>}
              </td>
              {actions && <td className="nowrap right">{actions(a)}</td>}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Kartu ringkas saldo per rekening untuk halaman Dashboard. */
export function BalanceOverviewCard() {
  const state = useApi<BalanceList>('/balances', undefined, { poll: true });
  useOnDataChanged(() => void state.reload());
  return (
    <Card
      flush
      title={state.data ? `Saldo per rekening · ${rupiah(state.data.totals.balance)}` : 'Saldo per rekening'}
      hint="Saldo sistem = transfer masuk − penarikan ± penyesuaian rekonsiliasi"
      actions={<Link href="/balances" className="btn sm">Saldo & rekonsiliasi →</Link>}
    >
      <DataState state={state} isEmpty={(d) => d.data.length === 0} empty={<>Belum ada rekening. <Link href="/bank-sources">Tambah sumber bank</Link></>}>
        {(d) => (
          <>
            {d.totals.unreconciled > 0 && (
              <div style={{ padding: '12px 16px 0' }}>
                <Callout kind="info">
                  {d.totals.unreconciled} rekening belum pernah direkonsiliasi, sehingga saldonya baru menghitung transfer yang terdeteksi.
                  Lakukan <Link href="/balances">rekonsiliasi</Link> dengan saldo di m-banking untuk menetapkan saldo awal.
                </Callout>
              </div>
            )}
            <AccountBalanceTable data={d.data} compact />
          </>
        )}
      </DataState>
    </Card>
  );
}

// ------------------------------------------------------------------ dialog

function AccountSelect({ accounts, value, onChange }: { accounts: AccountBalance[]; value: string; onChange: (v: string) => void }) {
  return (
    <Field label="Rekening" htmlFor="acc-select">
      <select id="acc-select" className="select" value={value} onChange={(e) => onChange(e.target.value)}>
        {accounts.map((a) => <option key={a.id} value={a.id}>{accountLabel(a)} — saldo {rupiah(a.balance)}</option>)}
      </select>
    </Field>
  );
}

function AmountField({ id, label, value, onChange, help }: { id: string; label: string; value: string; onChange: (v: string) => void; help?: ReactNode }) {
  const n = parseIntInput(value);
  return (
    <Field label={label} htmlFor={id} help={n !== undefined ? <>{rupiah(n)}{help && <> · {help}</>}</> : help}>
      <input id={id} className="input num" inputMode="numeric" placeholder="0" value={value} onChange={(e) => onChange(e.target.value)} />
    </Field>
  );
}

export function WithdrawalModal({ accounts, accountId, onClose, onDone }: {
  accounts: AccountBalance[];
  accountId?: string;
  onClose: () => void;
  onDone: (msg: string) => Promise<void> | void;
}) {
  const [acc, setAcc] = useState(accountId ?? accounts[0]?.id ?? '');
  const [amount, setAmount] = useState('');
  const [when, setWhen] = useState(nowLocalInput);
  const [category, setCategory] = useState(WITHDRAWAL_CATEGORIES[0]);
  const [description, setDescription] = useState('');
  const selected = accounts.find((a) => a.id === acc);
  const n = parseIntInput(amount);
  const after = selected && n ? selected.balance - n : null;

  return (
    <ConfirmModal
      title="Catat penarikan"
      confirmLabel="Simpan penarikan"
      confirmDisabled={!acc || !n}
      description="Uang keluar dari rekening (tarik tunai, transfer keluar, biaya bank, dll.) dicatat manual dan mengurangi saldo sistem."
      notePlaceholder="Mis. disetor ke kas toko oleh Budi"
      onClose={onClose}
      onConfirm={async (note) => {
        if (!n) throw new Error('Isi nominal penarikan');
        const r = await api.post<{ withdrawal: { entry_code: string }; balance: number }>('/withdrawals', {
          bank_source_id: acc, amount: n, occurred_at: localInputToIso(when), category, description: description.trim() || null, note,
        });
        await onDone(`Penarikan ${r.withdrawal.entry_code} dicatat · saldo ${selected ? `${selected.bank_code} · ${selected.account_alias} ` : ''}sekarang ${rupiah(r.balance)}`);
      }}
    >
      <AccountSelect accounts={accounts} value={acc} onChange={setAcc} />
      <div className="grid grid-2">
        <AmountField id="wd-amount" label="Nominal (Rp)" value={amount} onChange={setAmount} />
        <Field label="Waktu penarikan" htmlFor="wd-when" help="Jam perangkat Anda">
          <input id="wd-when" type="datetime-local" className="input" value={when} max={nowLocalInput()} onChange={(e) => setWhen(e.target.value)} />
        </Field>
      </div>
      <div className="grid grid-2">
        <Field label="Kategori" htmlFor="wd-cat">
          <select id="wd-cat" className="select" value={category} onChange={(e) => setCategory(e.target.value)}>
            {WITHDRAWAL_CATEGORIES.map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
        </Field>
        <Field label="Keterangan" htmlFor="wd-desc">
          <input id="wd-desc" className="input" maxLength={200} placeholder="Mis. ATM BCA Sudirman" value={description} onChange={(e) => setDescription(e.target.value)} />
        </Field>
      </div>
      {selected && after !== null && (
        after < 0 ? (
          <Callout kind="warn">Saldo sistem akan menjadi <b>{rupiah(after)}</b> (negatif). Periksa nominal, atau lakukan rekonsiliasi bila saldo sistem belum sesuai.</Callout>
        ) : (
          <div className="small muted">Saldo sistem setelah penarikan: <b>{rupiah(after)}</b></div>
        )
      )}
    </ConfirmModal>
  );
}

export function ReconcileModal({ accounts, accountId, onClose, onDone }: {
  accounts: AccountBalance[];
  accountId?: string;
  onClose: () => void;
  onDone: (msg: string) => Promise<void> | void;
}) {
  const [acc, setAcc] = useState(accountId ?? accounts[0]?.id ?? '');
  const [actual, setActual] = useState('');
  const [when, setWhen] = useState(nowLocalInput);
  const [adjust, setAdjust] = useState(true);
  const [system, setSystem] = useState<number | null>(null);
  const [previewErr, setPreviewErr] = useState<string | null>(null);
  const selected = accounts.find((a) => a.id === acc);
  const actualN = parseIntInput(actual);
  const asOf = localInputToIso(when);
  const diff = system !== null && actualN !== undefined ? actualN - system : null;

  // Saldo sistem pada waktu yang dipilih.
  useEffect(() => {
    if (!acc || !asOf) return undefined;
    let cancelled = false;
    setSystem(null);
    setPreviewErr(null);
    const t = setTimeout(() => {
      api.get<{ balance: number }>(`/balances/${acc}/at`, { time: asOf })
        .then((r) => { if (!cancelled) setSystem(r.balance); })
        .catch((e) => { if (!cancelled) setPreviewErr(errorMessage(e)); });
    }, 250);
    return () => { cancelled = true; clearTimeout(t); };
  }, [acc, asOf]);

  return (
    <ConfirmModal
      size="lg"
      title="Rekonsiliasi saldo"
      tone="success"
      confirmLabel="Simpan rekonsiliasi"
      confirmDisabled={!acc || actualN === undefined || system === null}
      description="Cocokkan saldo sistem dengan saldo sebenarnya di bank (m-banking / rekening koran) pada waktu yang sama."
      notePlaceholder="Mis. dicek dari m-banking BCA"
      onClose={onClose}
      onConfirm={async (note) => {
        if (actualN === undefined) throw new Error('Isi saldo aktual');
        const r = await api.post<{ reconciliation: { difference: number; adjusted: boolean }; adjustment: { entry_code: string } | null; balance: number }>('/reconciliations', {
          bank_source_id: acc, actual_balance: actualN, as_of: asOf, adjust, note,
        });
        const d = r.reconciliation.difference;
        await onDone(d === 0
          ? 'Rekonsiliasi tersimpan · saldo sistem sesuai dengan saldo bank'
          : r.adjustment
            ? `Rekonsiliasi tersimpan · selisih ${signedRupiah(d)} dibukukan (${r.adjustment.entry_code}) · saldo sekarang ${rupiah(r.balance)}`
            : `Rekonsiliasi tersimpan · selisih ${signedRupiah(d)} dicatat tanpa penyesuaian`);
      }}
    >
      {selected && !selected.last_reconciliation && (
        <Callout kind="info">
          Rekonsiliasi pertama sekaligus menetapkan <b>saldo awal</b> rekening ini: isi dengan saldo di m-banking saat ini dan biarkan
          “Sesuaikan saldo sistem” tercentang.
        </Callout>
      )}
      <AccountSelect accounts={accounts} value={acc} onChange={setAcc} />
      <div className="grid grid-2">
        <AmountField id="rc-actual" label="Saldo aktual di bank (Rp)" value={actual} onChange={setActual} />
        <Field label="Saldo per waktu" htmlFor="rc-when" help="Jam perangkat Anda">
          <input id="rc-when" type="datetime-local" className="input" value={when} max={nowLocalInput()} onChange={(e) => setWhen(e.target.value)} />
        </Field>
      </div>
      <dl className="kv compact">
        <dt>Saldo sistem pada waktu itu</dt>
        <dd className="num strong">{previewErr ? <span className="text-red">{previewErr}</span> : system === null ? <Spinner sm /> : rupiah(system)}</dd>
        <dt>Saldo aktual</dt>
        <dd className="num strong">{actualN !== undefined ? rupiah(actualN) : <span className="faint">-</span>}</dd>
        <dt>Selisih (aktual − sistem)</dt>
        <dd className={cx('num strong', diff !== null && diff > 0 && 'text-green', diff !== null && diff < 0 && 'text-red')}>
          {diff === null ? <span className="faint">-</span> : diff === 0 ? 'Sesuai (Rp 0)' : signedRupiah(diff)}
        </dd>
      </dl>
      <label className="checkbox">
        <input type="checkbox" checked={adjust} onChange={(e) => setAdjust(e.target.checked)} />
        <span>Sesuaikan saldo sistem dengan saldo aktual (selisih dibukukan sebagai entri penyesuaian <code>ADJ</code>)</span>
      </label>
      {!adjust && diff !== null && diff !== 0 && (
        <div className="small muted">Selisih hanya dicatat di riwayat rekonsiliasi; saldo sistem tidak berubah.</div>
      )}
    </ConfirmModal>
  );
}

export function VoidEntryModal({ entry, onClose, onDone }: {
  entry: { id: string; code: string; amount: number; label: string };
  onClose: () => void;
  onDone: (msg: string) => Promise<void> | void;
}) {
  return (
    <ConfirmModal
      title={`Batalkan ${entry.label}`}
      tone="danger"
      confirmLabel="Batalkan entri"
      noteRequired
      noteLabel="Alasan pembatalan"
      notePlaceholder="Mis. salah input nominal"
      description={<>Entri <b>{entry.code}</b> ({signedRupiah(entry.amount)}) tidak lagi dihitung dalam saldo. Entri tidak dihapus dan tetap tercatat beserta alasannya.</>}
      onClose={onClose}
      onConfirm={async (reason) => {
        await api.post(`/balance-entries/${entry.id}/void`, { reason });
        await onDone(`${entry.code} dibatalkan`);
      }}
    />
  );
}

export function NoAccounts() {
  return <Empty>Belum ada rekening. Tambahkan rekening di <Link href="/bank-sources">Sumber bank</Link>.</Empty>;
}

// ------------------------------------------------------------------ daftar penarikan & rekonsiliasi

type WdStatus = 'active' | 'voided' | 'all';
const WD_STATUS: { key: WdStatus; label: string }[] = [
  { key: 'active', label: 'Aktif' },
  { key: 'voided', label: 'Dibatalkan' },
  { key: 'all', label: 'Semua' },
];

export function WithdrawalsCard({ bankSourceId, accounts, actions }: { bankSourceId?: string; accounts?: AccountBalance[]; actions?: ReactNode }) {
  const toast = useToast();
  const { isAdmin } = useAuth();
  const [status, setStatus] = useState<WdStatus>('active');
  const [account, setAccount] = useState(bankSourceId ?? '');
  const [page, setPage] = useState(1);
  const [voiding, setVoiding] = useState<Withdrawal | null>(null);
  const state = useApi<WithdrawalList>('/withdrawals', { status, bank_source_id: bankSourceId ?? (account || undefined), page, page_size: 25 });
  useOnDataChanged(() => void state.reload());

  return (
    <Card
      flush
      title={state.data ? `Penarikan · ${rupiah(state.data.totals.amount)}` : 'Penarikan'}
      hint="Uang keluar yang dicatat manual; mengurangi saldo sistem"
      actions={actions}
    >
      <div className="row" style={{ gap: 8, padding: '10px 16px' }}>
        <div className="chips">
          {WD_STATUS.map((s) => (
            <button key={s.key} type="button" className={cx('chip', status === s.key && 'on')} onClick={() => { setStatus(s.key); setPage(1); }}>{s.label}</button>
          ))}
        </div>
        {!bankSourceId && accounts && accounts.length > 1 && (
          <select className="select sm" style={{ width: 'auto' }} value={account} aria-label="Filter rekening" onChange={(e) => { setAccount(e.target.value); setPage(1); }}>
            <option value="">Semua rekening</option>
            {accounts.map((a) => <option key={a.id} value={a.id}>{a.bank_code} · {a.account_alias}</option>)}
          </select>
        )}
      </div>
      <DataState state={state} isEmpty={(d) => d.data.length === 0} empty="Belum ada penarikan.">
        {(d) => (
          <>
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Kode / waktu</th>
                    {!bankSourceId && <th>Rekening</th>}
                    <th>Kategori / keterangan</th>
                    <th className="num">Nominal</th>
                    <th>Dicatat oleh</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {d.data.map((w) => (
                    <tr key={w.id} className={cx(w.voided_at && 'muted')}>
                      <td className="nowrap">
                        <span className="strong mono">{w.entry_code}</span>
                        <div className="sub num" title={dateTime(w.occurred_at)}>{dateTime(w.occurred_at, false)}</div>
                      </td>
                      {!bankSourceId && (
                        <td><Link href={routes.account(w.bank_source_id)}>{w.bank_code} · {w.account_alias}</Link></td>
                      )}
                      <td className="break">
                        {w.category ?? '-'}
                        {w.description && <div className="sub">{w.description}</div>}
                        {w.note && <div className="sub">📝 {w.note}</div>}
                      </td>
                      <td className={cx('num strong', !w.voided_at && 'text-red')} style={w.voided_at ? { textDecoration: 'line-through' } : undefined}>
                        −{rupiah(w.amount)}
                      </td>
                      <td className="small">
                        {w.created_by_email ?? '-'}
                        <div className="sub">{dateTime(w.created_at, false)}</div>
                      </td>
                      <td className="nowrap right">
                        {w.voided_at ? (
                          <span title={`${dateTime(w.voided_at)}${w.voided_by_email ? ` oleh ${w.voided_by_email}` : ''}`}>
                            <Badge tone="gray" sm>Dibatalkan</Badge>
                            {w.void_reason && <div className="sub">{w.void_reason}</div>}
                          </span>
                        ) : isAdmin ? (
                          <button type="button" className="btn xs danger-outline" onClick={() => setVoiding(w)}>Batalkan</button>
                        ) : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <Pagination pagination={d.pagination} onPage={setPage} />
          </>
        )}
      </DataState>
      {voiding && (
        <VoidEntryModal
          entry={{ id: voiding.id, code: voiding.entry_code, amount: -voiding.amount, label: 'penarikan' }}
          onClose={() => setVoiding(null)}
          onDone={(msg) => toast.success(msg)}
        />
      )}
    </Card>
  );
}

export function ReconciliationsCard({ bankSourceId, actions }: { bankSourceId?: string; actions?: ReactNode }) {
  const toast = useToast();
  const { isAdmin } = useAuth();
  const [page, setPage] = useState(1);
  const [voiding, setVoiding] = useState<Reconciliation | null>(null);
  const state = useApi<Paged<Reconciliation>>('/reconciliations', { bank_source_id: bankSourceId, page, page_size: 25 });
  useOnDataChanged(() => void state.reload());

  return (
    <Card flush title="Riwayat rekonsiliasi" hint="Perbandingan saldo aktual bank dengan saldo sistem" actions={actions}>
      <DataState state={state} isEmpty={(d) => d.data.length === 0} empty="Belum pernah direkonsiliasi.">
        {(d) => (
          <>
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Saldo per</th>
                    {!bankSourceId && <th>Rekening</th>}
                    <th className="num">Saldo aktual</th>
                    <th className="num">Saldo sistem</th>
                    <th className="num">Selisih</th>
                    <th>Penyesuaian</th>
                    <th>Dicatat oleh</th>
                  </tr>
                </thead>
                <tbody>
                  {d.data.map((r) => (
                    <tr key={r.id}>
                      <td className="nowrap num" title={dateTime(r.as_of)}>
                        {dateTime(r.as_of, false)}
                        {r.note && <div className="sub" style={{ whiteSpace: 'normal' }}>📝 {r.note}</div>}
                      </td>
                      {!bankSourceId && <td><Link href={routes.account(r.bank_source_id)}>{r.bank_code} · {r.account_alias}</Link></td>}
                      <td className="num strong">{rupiah(r.actual_balance)}</td>
                      <td className="num">{rupiah(r.system_balance)}</td>
                      <td className={cx('num strong', r.difference > 0 && 'text-green', r.difference < 0 && 'text-red')}>
                        {r.difference === 0 ? <Badge tone="green" sm dot>Sesuai</Badge> : signedRupiah(r.difference)}
                      </td>
                      <td className="nowrap">
                        {r.adjustment_code ? (
                          r.adjustment_voided_at ? (
                            <><span className="mono small" style={{ textDecoration: 'line-through' }}>{r.adjustment_code}</span> <Badge tone="gray" sm>dibatalkan</Badge></>
                          ) : (
                            <>
                              <span className="mono small">{r.adjustment_code}</span>
                              {isAdmin && r.adjustment_id && (
                                <> <button type="button" className="btn xs danger-outline" onClick={() => setVoiding(r)}>Batalkan</button></>
                              )}
                            </>
                          )
                        ) : (
                          <span className="faint">{r.difference === 0 ? '-' : 'tidak disesuaikan'}</span>
                        )}
                      </td>
                      <td className="small">
                        {r.created_by_email ?? '-'}
                        <div className="sub">{dateTime(r.created_at, false)}</div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <Pagination pagination={d.pagination} onPage={setPage} />
          </>
        )}
      </DataState>
      {voiding?.adjustment_id && voiding.adjustment_code && (
        <VoidEntryModal
          entry={{ id: voiding.adjustment_id, code: voiding.adjustment_code, amount: voiding.difference, label: 'penyesuaian' }}
          onClose={() => setVoiding(null)}
          onDone={(msg) => toast.success(msg)}
        />
      )}
    </Card>
  );
}
