-- Notifikasi WhatsApp lewat server GOWA (go-whatsapp-web-multidevice): outbox + log pengiriman.
-- Satu baris = satu pesan ke satu nomor/grup. Dikirim worker dengan retry backoff.
CREATE TABLE whatsapp_messages (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  kind             TEXT NOT NULL CHECK (kind IN ('transaction','alert','test')),
  recipient        TEXT NOT NULL,
  message          TEXT NOT NULL,
  transaction_id   UUID REFERENCES incoming_transactions(id) ON DELETE SET NULL,
  alert_id         UUID REFERENCES alerts(id) ON DELETE SET NULL,
  status           TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','SENDING','SENT','FAILED','DEAD')),
  attempts         INTEGER NOT NULL DEFAULT 0,
  max_attempts     INTEGER NOT NULL DEFAULT 6,
  next_attempt_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_attempt_at  TIMESTAMPTZ,
  last_error       TEXT,
  gowa_message_id  TEXT,
  sent_at          TIMESTAMPTZ,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Satu transaksi hanya dikirim sekali ke tiap nomor.
CREATE UNIQUE INDEX whatsapp_messages_trx_recipient_idx ON whatsapp_messages (transaction_id, recipient) WHERE kind = 'transaction';
CREATE INDEX whatsapp_messages_due_idx ON whatsapp_messages (next_attempt_at) WHERE status IN ('PENDING','FAILED');
CREATE INDEX whatsapp_messages_created_idx ON whatsapp_messages (created_at DESC);

ALTER TABLE whatsapp_messages ENABLE ROW LEVEL SECURITY;
