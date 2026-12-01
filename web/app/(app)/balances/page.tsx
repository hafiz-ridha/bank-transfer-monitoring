'use client';
import Link from 'next/link';
import { useState } from 'react';
import {
  AccountBalanceTable, NoAccounts, ReconcileModal, ReconciliationsCard, WithdrawalModal, WithdrawalsCard,
} from '@/components/balances';
import { useToast } from '@/components/toast';
import { Callout, Card, DataState, PageHeader, Stat } from '@/components/ui';
import { num, rupiah } from '@/lib/format';
import { useApi, useOnDataChanged } from '@/lib/hooks';
import { routes } from '@/lib/routes';
import type { BalanceList } from '@/lib/types';

type Dialog = { kind: 'withdraw' | 'reconcile'; accountId?: string } | null;

export default function BalancesPage() {
  const toast = useToast();
  const state = useApi<BalanceList>('/balances', undefined, { poll: true });
  useOnDataChanged(() => void state.reload());
  const [dialog, setDialog] = useState<Dialog>(null);
  const accounts = state.data?.data ?? [];
  const hasAccounts = accounts.length > 0;

  return (
    <>
      <PageHeader
        title="Saldo & rekonsiliasi"
        subtitle="Saldo sistem tiap rekening = transfer masuk terdeteksi − penarikan manual ± penyesuaian rekonsiliasi."
        updatedAt={state.updatedAt}
        onRefresh={() => void state.reload()}
        actions={hasAccounts && (
          <>
            <button type="button" className="btn" onClick={() => setDialog({ kind: 'withdraw' })}>➖ Catat penarikan</button>
            <button type="button" className="btn primary" onClick={() => setDialog({ kind: 'reconcile' })}>⚖ Rekonsiliasi</button>
          </>
        )}
      />

      <DataState state={state}>
        {(d) => (
          <div className="stack gap-lg">
            <div className="grid grid-auto">
              <Stat label="Total saldo sistem" value={rupiah(d.totals.balance)} small sub={`${num(d.totals.accounts)} rekening`} />
              <Stat label="Masuk hari ini" tone="green" value={rupiah(d.totals.incoming_today)} small href="/transactions" />
              <Stat label="Penarikan hari ini" tone={d.totals.withdrawal_today ? 'red' : undefined} value={rupiah(d.totals.withdrawal_today)} small />
              <Stat label="Belum direkonsiliasi" tone={d.totals.unreconciled ? 'yellow' : 'green'} value={num(d.totals.unreconciled)} sub="rekening" />
            </div>

            {d.totals.unreconciled > 0 && (
              <Callout kind="info" title="Tetapkan saldo awal lewat rekonsiliasi">
                Rekening yang belum pernah direkonsiliasi hanya menghitung transfer masuk yang terdeteksi sejak monitoring berjalan.
                Klik <b>Rekonsiliasi</b>, lalu isi saldo yang tertera di m-banking saat ini. Selisihnya dibukukan sebagai saldo awal.
              </Callout>
            )}
            {d.unassigned.count > 0 && (
              <Callout kind="warn">
                {num(d.unassigned.count)} transfer masuk ({rupiah(d.unassigned.amount)}) tidak terhubung ke rekening mana pun sehingga tidak dihitung dalam saldo.
              </Callout>
            )}

            <Card flush title="Saldo per rekening" hint="Klik nama rekening untuk melihat mutasi & saldo berjalan">
              {d.data.length === 0 ? <NoAccounts /> : (
                <AccountBalanceTable
                  data={d.data}
                  actions={(a) => (
                    <div className="row" style={{ gap: 6, justifyContent: 'flex-end', flexWrap: 'nowrap' }}>
                      <button type="button" className="btn xs" onClick={() => setDialog({ kind: 'withdraw', accountId: a.id })}>➖ Penarikan</button>
                      <button type="button" className="btn xs" onClick={() => setDialog({ kind: 'reconcile', accountId: a.id })}>⚖ Rekonsiliasi</button>
                      <Link href={routes.account(a.id)} className="btn xs">Mutasi →</Link>
                    </div>
                  )}
                />
              )}
            </Card>

            <WithdrawalsCard accounts={d.data} />
            <ReconciliationsCard />
          </div>
        )}
      </DataState>

      {dialog?.kind === 'withdraw' && hasAccounts && (
        <WithdrawalModal accounts={accounts} accountId={dialog.accountId} onClose={() => setDialog(null)} onDone={(m) => toast.success(m)} />
      )}
      {dialog?.kind === 'reconcile' && hasAccounts && (
        <ReconcileModal accounts={accounts} accountId={dialog.accountId} onClose={() => setDialog(null)} onDone={(m) => toast.success(m)} />
      )}
    </>
  );
}
