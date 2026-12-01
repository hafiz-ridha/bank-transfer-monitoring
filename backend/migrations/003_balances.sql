-- Saldo per rekening (bank_sources).
-- Saldo sistem = semua transfer masuk (incoming_transactions) + entri buku yang tidak dibatalkan:
--   WITHDRAWAL  penarikan / uang keluar yang dicatat manual (nominal negatif)
--   ADJUSTMENT  penyesuaian dari rekonsiliasi (selisih saldo aktual bank - saldo sistem, bisa +/-)
-- Saldo awal rekening diisi lewat rekonsiliasi pertama (penyesuaian = saldo aktual - saldo sistem).

CREATE TABLE balance_reconciliations (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  bank_source_id   UUID NOT NULL REFERENCES bank_sources(id) ON DELETE RESTRICT,
  as_of            TIMESTAMPTZ NOT NULL,          -- saldo aktual dicek per waktu ini
  actual_balance   BIGINT NOT NULL,               -- saldo menurut bank (m-banking / rekening koran)
  system_balance   BIGINT NOT NULL,               -- saldo sistem pada as_of, sebelum penyesuaian
  difference       BIGINT NOT NULL,               -- actual_balance - system_balance
  adjusted         BOOLEAN NOT NULL DEFAULT FALSE, -- selisih dibukukan sebagai entri ADJUSTMENT
  note             TEXT,
  created_by       UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX balance_reconciliations_source_idx ON balance_reconciliations (bank_source_id, as_of DESC);

CREATE SEQUENCE balance_entry_seq;
CREATE TABLE balance_entries (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  entry_code         TEXT NOT NULL UNIQUE,         -- WD-000001 (penarikan) / ADJ-000001 (penyesuaian)
  bank_source_id     UUID NOT NULL REFERENCES bank_sources(id) ON DELETE RESTRICT,
  entry_type         TEXT NOT NULL CHECK (entry_type IN ('WITHDRAWAL','ADJUSTMENT')),
  amount             BIGINT NOT NULL CHECK (amount <> 0),
  occurred_at        TIMESTAMPTZ NOT NULL,
  category           TEXT,
  description        TEXT,
  note               TEXT,
  reconciliation_id  UUID REFERENCES balance_reconciliations(id) ON DELETE SET NULL,
  created_by         UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  voided_at          TIMESTAMPTZ,
  voided_by          UUID REFERENCES users(id) ON DELETE SET NULL,
  void_reason        TEXT,
  CHECK (entry_type <> 'WITHDRAWAL' OR amount < 0)
);
CREATE INDEX balance_entries_source_idx ON balance_entries (bank_source_id, occurred_at DESC);
CREATE INDEX incoming_transactions_source_time_idx ON incoming_transactions (bank_source_id, received_time);

ALTER TABLE balance_reconciliations ENABLE ROW LEVEL SECURITY;
ALTER TABLE balance_entries         ENABLE ROW LEVEL SECURITY;
