-- Transfer masuk yang DIINPUT MANUAL oleh admin karena notifikasi banknya tidak terbaca HP
-- (HP mati, notifikasi terhapus, aplikasi bank tidak mengirim notifikasi, dll.).
--  - entry_source       : NOTIFICATION (dari HP) atau MANUAL (input admin).
--  - created_by         : admin yang menginput (MANUAL).
--  - manual_reason      : alasan input manual (wajib di API).
--  - confirmed_at       : notifikasi HP untuk transfer yang sama akhirnya masuk dan DITEMPELKAN ke
--                         transaksi manual ini (notification_event_id ikut terisi), bukan dibuat baru.
--  - possible_duplicate_of : transaksi dari notifikasi yang MUNGKIN sama dengan transaksi manual
--                         (nominal & rekening sama, waktu berdekatan, tapi tak bisa dipastikan).
--                         Ditahan: tidak dicocokkan otomatis & tidak tampil di API POS sampai admin
--                         memutuskan (gabungkan ke transaksi manual / bukan duplikat).
ALTER TABLE incoming_transactions
  ADD COLUMN entry_source TEXT NOT NULL DEFAULT 'NOTIFICATION' CHECK (entry_source IN ('NOTIFICATION','MANUAL')),
  ADD COLUMN created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN manual_reason TEXT,
  ADD COLUMN confirmed_at TIMESTAMPTZ,
  ADD COLUMN possible_duplicate_of UUID REFERENCES incoming_transactions(id) ON DELETE SET NULL;

-- Transaksi manual yang belum dikonfirmasi notifikasi (dicari setiap notifikasi transfer masuk).
CREATE INDEX incoming_transactions_manual_open_idx ON incoming_transactions (bank_source_id, amount)
  WHERE entry_source = 'MANUAL' AND notification_event_id IS NULL;
CREATE INDEX incoming_transactions_duplicate_idx ON incoming_transactions (possible_duplicate_of)
  WHERE possible_duplicate_of IS NOT NULL;
