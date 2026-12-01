'use client';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { Suspense, useMemo, useState } from 'react';
import {
  ReconBadge, ReconcileModal, ReconciliationsCard, WithdrawalModal, WithdrawalsCard, signedRupiah,
} from '@/components/balances';
import { MatchStatusBadge } from '@/components/status';
import { useToast } from '@/components/toast';
import { Badge, Card, DataState, ErrorBox, Loading, PageHeader, Pagination, Stat, Tabs, cx } from '@/components/ui';
import { dateTime, firstOfMonthYmd, num, rupiah, todayYmd } from '@/lib/format';
import { useApi, useOnDataChanged } from '@/lib/hooks';
import { routes } from '@/lib/routes';
import type { AccountBalance, LedgerKind, LedgerResponse } from '@/lib/types';

type Tab = 'ledger' | 'withdrawals' | 'reconciliations';
type Dialog = 'withdraw' | 'reconcile' | null;

const KIND: Record<LedgerKind, { label: string; tone: 'green' | 'red' | 'blue' }> = {
  IN: { label: 'Masuk', tone: 'green' },
  WITHDRAWAL: { label: 'Penarikan', tone: 'red' },
  ADJUSTMENT: { label: 'Penyesuaian', tone: 'blue' },
};
const KIND_FILTERS: { value: '' | LedgerKind; label: string }[] = [
  { value: '', label: 'Semua' },
  { value: 'IN', label: 'Masuk' },
  { value: 'WITHDRAWAL', label: 'Penarikan' },
  { value: 'ADJUSTMENT', label: 'Penyesuaian' },
];

export default function AccountBalancePage() {
  return (
    <Suspense fallback={<Loading />}>
      <AccountBalanceView />
    </Suspense>
  );
}

function AccountBalanceView() {
  const id = useSearchParams().get('id') ?? '';
  const toast = useToast();
  const state = useApi<AccountBalance>(id ? `/balances/${id}` : null, undefined, { poll: true });
  useOnDataChanged(() => void state.reload());
  const [tab, setTab] = useState<Tab>('ledger');
  const [dialog, setDialog] = useState<Dialog>(null);
  const crumbs = [{ href: '/balances', label: 'Saldo & rekonsiliasi' }];

  if (state.error && !state.data) {
    return (
      <>
        <PageHeader title="Saldo rekening" breadcrumb={crumbs} />
        <ErrorBox error={state.error} onRetry={() => void state.reload()} />
      </>
    );
  }
  if (!state.data) return <Loading />;
  const a = state.data;
  const r = a.last_reconciliation;

  return (
    <>
      <PageHeader
        breadcrumb={crumbs}
        title={<span className="row" style={{ gap: 10 }}>{a.bank_code} · {a.account_alias} {!a.is_active && <Badge tone="gray">nonaktif</Badge>}</span>}
        subtitle={[a.bank_name, a.account_identifier && `No. …${a.account_identifier}`, a.account_holder].filter(Boolean).join(' · ')}
        updatedAt={state.updatedAt}
        onRefresh={() => void state.reload()}
        actions={
          <>
            <button type="button" className="btn" onClick={() => setDialog('withdraw')}>➖ Catat penarikan</button>
            <button type="button" className="btn primary" onClick={() => setDialog('reconcile')}>⚖ Rekonsiliasi</button>
          </>
        }
      />

      <div className="stack gap-lg">
        <div className="grid grid-auto">
          <Stat label="Saldo sistem" tone={a.balance < 0 ? 'red' : undefined} value={rupiah(a.balance)} small
            sub={a.last_activity_at ? `Mutasi terakhir ${dateTime(a.last_activity_at, false)}` : 'Belum ada mutasi'} />
          <Stat label="Total transfer masuk" tone="green" value={rupiah(a.incoming_total)} small sub={`${num(a.incoming_count)} transaksi`}
            href={`/transactions?bank_source_id=${a.id}`} />
          <Stat label="Total penarikan" tone={a.withdrawal_total ? 'red' : undefined} value={rupiah(a.withdrawal_total)} small />
          <Stat label="Penyesuaian rekonsiliasi" value={signedRupiah(a.adjustment_total)} small />
          <Stat label="Rekonsiliasi terakhir" value={<ReconBadge r={r} />} small
            sub={r ? `Saldo bank ${rupiah(r.actual_balance)} per ${dateTime(r.as_of, false)}` : 'Klik Rekonsiliasi untuk menetapkan saldo awal'} />
        </div>

        <Tabs<Tab>
          tabs={[
            { key: 'ledger', label: 'Mutasi & saldo berjalan' },
            { key: 'withdrawals', label: 'Penarikan' },
            { key: 'reconciliations', label: 'Rekonsiliasi' },
          ]}
          active={tab}
          onChange={setTab}
        />

        {tab === 'ledger' && <Ledger accountId={a.id} />}
        {tab === 'withdrawals' && <WithdrawalsCard bankSourceId={a.id} />}
        {tab === 'reconciliations' && <ReconciliationsCard bankSourceId={a.id} />}
      </div>

      {dialog === 'withdraw' && <WithdrawalModal accounts={[a]} accountId={a.id} onClose={() => setDialog(null)} onDone={(m) => toast.success(m)} />}
      {dialog === 'reconcile' && <ReconcileModal accounts={[a]} accountId={a.id} onClose={() => setDialog(null)} onDone={(m) => toast.success(m)} />}
    </>
  );
}

function Ledger({ accountId }: { accountId: string }) {
  const [from, setFrom] = useState(firstOfMonthYmd());
  const [to, setTo] = useState(todayYmd());
  const [kind, setKind] = useState<'' | LedgerKind>('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);
  const query = useMemo(() => ({ date_from: from || undefined, date_to: to || undefined, kind: kind || undefined, page, page_size: pageSize }), [from, to, kind, page, pageSize]);
  const state = useApi<LedgerResponse>(`/balances/${accountId}/ledger`, query);
  useOnDataChanged(() => void state.reload());
  const preset = (f: string, t: string) => { setFrom(f); setTo(t); setPage(1); };
  const t = state.data?.totals;

  return (
    <Card flush title="Mutasi rekening" hint="Saldo berjalan dihitung dari semua mutasi sebelumnya (transfer masuk, penarikan, penyesuaian)">
      <div className="filters" style={{ paddingBottom: 0 }}>
        <div className="field">
          <label htmlFor="l-from">Dari tanggal</label>
          <input id="l-from" type="date" className="input" value={from} onChange={(e) => { setFrom(e.target.value); setPage(1); }} />
        </div>
        <div className="field">
          <label htmlFor="l-to">Sampai tanggal</label>
          <input id="l-to" type="date" className="input" value={to} onChange={(e) => { setTo(e.target.value); setPage(1); }} />
        </div>
      </div>
      <div className="stack" style={{ padding: '10px 16px 14px', gap: 8 }}>
        <div className="row" style={{ gap: 6 }}>
          <span className="label" style={{ marginRight: 4 }}>Jenis:</span>
          <div className="chips">
            {KIND_FILTERS.map((k) => (
              <button key={k.value || 'all'} type="button" className={cx('chip', kind === k.value && 'on')} onClick={() => { setKind(k.value); setPage(1); }}>{k.label}</button>
            ))}
          </div>
        </div>
        <div className="row" style={{ gap: 6 }}>
          <span className="label" style={{ marginRight: 4 }}>Periode:</span>
          <button type="button" className="chip" onClick={() => preset(todayYmd(), todayYmd())}>Hari ini</button>
          <button type="button" className="chip" onClick={() => preset(todayYmd(-6), todayYmd())}>7 hari</button>
          <button type="button" className="chip" onClick={() => preset(firstOfMonthYmd(), todayYmd())}>Bulan ini</button>
          <button type="button" className="chip" onClick={() => preset('', '')}>Semua</button>
        </div>
      </div>
      {t && (
        <div className="grid grid-auto" style={{ padding: '0 16px 14px' }}>
          <Stat label="Saldo awal periode" value={rupiah(t.opening_balance)} small />
          <Stat label="Masuk" tone="green" value={`+${rupiah(t.incoming)}`} small />
          <Stat label="Penarikan" tone={t.withdrawals ? 'red' : undefined} value={`−${rupiah(t.withdrawals)}`} small />
          <Stat label="Penyesuaian" value={signedRupiah(t.adjustments)} small />
          <Stat label="Saldo akhir periode" value={rupiah(t.closing_balance)} small />
        </div>
      )}
      <DataState state={state} isEmpty={(d) => d.data.length === 0} empty="Tidak ada mutasi pada periode ini.">
        {(d) => (
          <>
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Waktu</th>
                    <th>Kode</th>
                    <th>Jenis</th>
                    <th>Keterangan</th>
                    <th className="num">Nominal</th>
                    <th className="num">Saldo</th>
                  </tr>
                </thead>
                <tbody>
                  {d.data.map((m) => (
                    <tr key={`${m.kind}-${m.id}`}>
                      <td className="nowrap num" title={dateTime(m.occurred_at)}>{dateTime(m.occurred_at, false)}</td>
                      <td className="nowrap">
                        {m.kind === 'IN'
                          ? <Link href={routes.transaction(m.id)} className="strong mono small">{m.ref}</Link>
                          : <span className="strong mono small">{m.ref}</span>}
                      </td>
                      <td><Badge tone={KIND[m.kind].tone} sm>{KIND[m.kind].label}</Badge></td>
                      <td className="break">
                        {m.kind === 'IN' ? (
                          <>
                            {m.description ?? <span className="faint">pengirim tidak terbaca</span>}
                            {m.status && <div className="mt-1"><MatchStatusBadge status={m.status} /></div>}
                          </>
                        ) : (
                          <>
                            {m.category ?? '-'}
                            {m.description && <div className="sub">{m.description}</div>}
                            {m.created_by_email && <div className="sub">oleh {m.created_by_email}</div>}
                          </>
                        )}
                      </td>
                      <td className={cx('num strong', m.amount > 0 ? 'text-green' : 'text-red')}>{signedRupiah(m.amount)}</td>
                      <td className={cx('num', m.balance_after < 0 && 'text-red')}>{rupiah(m.balance_after)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <Pagination pagination={d.pagination} onPage={setPage} pageSize={pageSize} onPageSize={(n) => { setPageSize(n); setPage(1); }} />
          </>
        )}
      </DataState>
    </Card>
  );
}
