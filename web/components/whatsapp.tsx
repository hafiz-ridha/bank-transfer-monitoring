'use client';
// Koneksi WhatsApp lewat server GOWA (pola sama dengan Syiar Masjid) + log pesan WhatsApp.
import Link from 'next/link';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useToast } from './toast';
import { Badge, Callout, Card, ConfirmModal, DataState, Empty, Field, Modal, Pagination, Spinner } from './ui';
import { api, errorMessage } from '@/lib/api';
import { dateTime } from '@/lib/format';
import { useApi } from '@/lib/hooks';
import { WA_KIND, WA_STATUS } from '@/lib/labels';
import { formatWaRecipient, normalizeWaRecipient, parseWaRecipients } from '@/lib/phone';
import { routes } from '@/lib/routes';
import type {
  Paged, WhatsAppGroup, WhatsAppMessage, WhatsAppMessageStatus, WhatsAppQr, WhatsAppServerDevices, WhatsAppState, WhatsAppTestResult,
} from '@/lib/types';

const SOURCE_LABEL = { app: 'diatur di dashboard', env: 'dari .env server', '': 'belum diatur' } as const;

export function WaStatusBadge({ status }: { status: WhatsAppMessageStatus }) {
  const s = WA_STATUS[status] ?? { label: status, tone: 'gray' as const };
  return <Badge tone={s.tone} sm>{s.label}</Badge>;
}

const isGroup = (r: string) => r.endsWith('@g.us');

/** Label tujuan: nomor diformat (+62 …), grup memakai namanya bila diketahui. */
export function recipientLabel(r: string, names?: Record<string, string>): string {
  return isGroup(r) && names?.[r] ? `Grup ${names[r]}` : formatWaRecipient(r);
}

/** Pratinjau nomor setelah dikonversi ke format internasional. */
export function WaRecipientPreview({ value, names }: { value: string; names?: Record<string, string> }) {
  const { valid, invalid } = parseWaRecipients(value);
  if (!valid.length && !invalid.length) return null;
  return (
    <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
      {valid.map((r) => (
        <Badge key={r} tone={isGroup(r) ? 'blue' : 'green'} sm title={r}>{isGroup(r) ? '👥 ' : ''}{recipientLabel(r, names)}</Badge>
      ))}
      {invalid.map((r) => <Badge key={r} tone="red" sm title="Nomor tidak valid">✕ {r}</Badge>)}
    </div>
  );
}

// ------------------------------------------------------------------ grup WhatsApp

// Daftar grup dari device GOWA disimpan sementara di memori agar tidak memanggil WhatsApp berulang-ulang.
let groupsPromise: Promise<WhatsAppGroup[]> | null = null;
let groupNames: Record<string, string> = {};
const groupListeners = new Set<(names: Record<string, string>) => void>();

function loadWaGroups(fresh = false): Promise<WhatsAppGroup[]> {
  if (!groupsPromise || fresh) {
    const p = api.get<{ data: WhatsAppGroup[] }>('/whatsapp/groups').then((r) => {
      groupNames = Object.fromEntries(r.data.filter((g) => g.name).map((g) => [g.id, g.name]));
      groupListeners.forEach((fn) => fn(groupNames));
      return r.data;
    });
    groupsPromise = p;
    p.catch(() => { if (groupsPromise === p) groupsPromise = null; });
  }
  return groupsPromise;
}

/** Device GOWA berganti: daftar grup lama tidak berlaku lagi. */
function forgetWaGroups() {
  groupsPromise = null;
  groupNames = {};
  groupListeners.forEach((fn) => fn(groupNames));
}

/** Nama grup per ID …@g.us (khusus admin; diam saja bila GOWA belum siap). */
export function useWaGroupNames(active: boolean): Record<string, string> {
  const [names, setNames] = useState(groupNames);
  useEffect(() => {
    if (!active) return undefined;
    let alive = true;
    groupListeners.add(setNames);
    loadWaGroups().then(() => { if (alive) setNames(groupNames); }).catch(() => undefined);
    return () => { alive = false; groupListeners.delete(setNames); };
  }, [active]);
  return names;
}

/** Ganti semua ID grup di teks tujuan dengan pilihan baru; nomor biasa dibiarkan apa adanya. */
function withGroups(text: string, groupIds: string[]): string {
  const kept = text.split(/[,;\n]+/).map((v) => v.trim()).filter((v) => v && !isGroup(normalizeWaRecipient(v) ?? ''));
  return [...kept, ...groupIds].join(', ');
}

/** Input tujuan WhatsApp (nomor dipisah koma) + tombol pilih grup + pratinjau. */
export function WaRecipientsInput({ id, value, onChange, readOnly = false, canPickGroups, placeholder = '081234567890, 081398765432' }: {
  id: string; value: string; onChange: (v: string) => void; readOnly?: boolean; canPickGroups: boolean; placeholder?: string;
}) {
  const [picking, setPicking] = useState(false);
  const names = useWaGroupNames(canPickGroups && value.includes('@g.us'));
  const groups = parseWaRecipients(value).valid.filter(isGroup);
  return (
    <>
      <div className="row" style={{ flexWrap: 'nowrap' }}>
        <input id={id} className="input mono" style={{ flex: 1, minWidth: 0 }} placeholder={placeholder} value={value}
          onChange={(e) => onChange(e.target.value)} disabled={readOnly} />
        {canPickGroups && !readOnly && (
          <button type="button" className="btn sm nowrap" onClick={() => setPicking(true)} title="Pilih grup WhatsApp yang diikuti nomor pengirim">
            👥 Pilih grup…
          </button>
        )}
      </div>
      <WaRecipientPreview value={value} names={names} />
      {picking && (
        <GroupPicker
          selected={groups}
          onClose={() => setPicking(false)}
          onApply={(ids) => { onChange(withGroups(value, ids)); setPicking(false); }}
        />
      )}
    </>
  );
}

type GroupRow = WhatsAppGroup & { missing?: boolean };

/** Daftar grup yang diikuti device GOWA; centang untuk dijadikan tujuan. */
function GroupPicker({ selected, onClose, onApply }: {
  selected: string[]; onClose: () => void; onApply: (groupIds: string[]) => void;
}) {
  const [groups, setGroups] = useState<WhatsAppGroup[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [q, setQ] = useState('');
  const [picked, setPicked] = useState<string[]>(selected);

  const load = useCallback(async () => {
    setLoading(true);
    setErr(null);
    try {
      setGroups(await loadWaGroups(true));
    } catch (e) {
      setErr(errorMessage(e));
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const rows = useMemo<GroupRow[]>(() => {
    const list = groups ?? [];
    // Grup yang sudah jadi tujuan tapi tidak ada di daftar (mis. nomor pengirim sudah keluar) tetap ditampilkan.
    const missing = groups === null ? [] : selected.filter((id) => !list.some((g) => g.id === id))
      .map((id): GroupRow => ({ id, name: '', participants: null, announce: false, missing: true }));
    const term = q.trim().toLowerCase();
    return [...missing, ...list].filter((g) => !term || g.name.toLowerCase().includes(term) || g.id.includes(term));
  }, [groups, selected, q]);

  const toggle = (id: string) => setPicked((cur) => (cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]));

  return (
    <Modal
      title="Pilih grup WhatsApp"
      size="lg"
      onClose={onClose}
      footer={
        <>
          <span className="small muted" style={{ flex: 1 }}>{picked.length} grup dipilih</span>
          <button type="button" className="btn" onClick={onClose}>Batal</button>
          <button type="button" className="btn primary" onClick={() => onApply(picked)} disabled={!groups && !picked.length}>Terapkan</button>
        </>
      }
    >
      <div className="stack">
        <div className="row" style={{ flexWrap: 'nowrap' }}>
          <input className="input sm" style={{ flex: 1 }} placeholder="Cari nama grup…" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Cari grup" />
          <button type="button" className="btn sm" onClick={() => void load()} disabled={loading} aria-label="Muat ulang daftar grup">{loading ? <Spinner sm /> : '↻'}</button>
        </div>
        {err && <Callout kind="danger">{err}</Callout>}
        {loading && !groups ? (
          <div className="row muted small"><Spinner sm /> Mengambil daftar grup dari WhatsApp…</div>
        ) : !groups ? null : rows.length === 0 ? (
          <Empty>{q ? 'Tidak ada grup yang cocok.' : 'Nomor pengirim belum bergabung ke grup mana pun.'}</Empty>
        ) : (
          <div className="table-wrap" style={{ maxHeight: 380, overflowY: 'auto' }}>
            <table className="table compact">
              <thead><tr><th /><th>Grup</th><th className="num">Anggota</th><th>Catatan</th></tr></thead>
              <tbody>
                {rows.map((g) => (
                  <tr key={g.id} onClick={() => toggle(g.id)} style={{ cursor: 'pointer' }} className={g.missing ? 'row-muted' : undefined}>
                    <td>
                      <input type="checkbox" aria-label={`Pilih ${g.name || g.id}`} checked={picked.includes(g.id)}
                        onChange={() => toggle(g.id)} onClick={(e) => e.stopPropagation()} />
                    </td>
                    <td className="small">
                      {g.name || <span className="muted">(tanpa nama)</span>}
                      <div className="sub mono">{g.id}</div>
                    </td>
                    <td className="num small">{g.participants ?? '-'}</td>
                    <td className="small">
                      {g.missing
                        ? <Badge tone="red" sm title="Grup ini tidak ada di daftar grup nomor pengirim">tidak ditemukan</Badge>
                        : g.announce && <Badge tone="yellow" sm title="Hanya admin grup yang bisa mengirim pesan">hanya admin</Badge>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <p className="small muted" style={{ margin: 0 }}>
          Nomor pengirim (device GOWA yang dipakai) harus menjadi anggota grup. Grup bertanda <b>hanya admin</b> hanya bisa dikirimi
          bila nomor pengirim adalah admin grup tersebut.
        </p>
      </div>
    </Modal>
  );
}

function jidNumber(jid: string) {
  const n = jid.split('@')[0]?.split(':')[0] ?? '';
  return n ? formatWaRecipient(n) : '';
}

// ------------------------------------------------------------------ koneksi & perangkat

export function WhatsAppConnectionCard({ isAdmin }: { isAdmin: boolean }) {
  const toast = useToast();
  const state = useApi<WhatsAppState>(isAdmin ? '/whatsapp/state' : null);
  const [mode, setMode] = useState<'none' | 'qr' | 'code'>('none');
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [confirmLogout, setConfirmLogout] = useState(false);
  const [picker, setPicker] = useState(false);

  if (!isAdmin) {
    return (
      <Card title="Koneksi WhatsApp (GOWA)">
        <Empty>Koneksi WhatsApp hanya dapat dilihat & diatur admin.</Empty>
      </Card>
    );
  }

  const s = state.data;
  const run = async (key: string, fn: () => Promise<WhatsAppState | void>, success?: string) => {
    setBusy(key);
    setErr(null);
    try {
      const r = await fn();
      if (r) state.setData(r);
      if (success) toast.success(success);
    } catch (e) {
      setErr(errorMessage(e));
    } finally {
      setBusy(null);
    }
  };

  const badge = !s ? null
    : s.ok ? <Badge tone="green" dot>Terhubung</Badge>
      : !s.configured ? <Badge tone="gray">Belum diatur</Badge>
        : <Badge tone="orange" dot>Belum login / terputus</Badge>;

  return (
    <Card
      title="Koneksi WhatsApp (GOWA)"
      hint={<>Pesan dikirim lewat server <a href="https://github.com/aldinokemal/go-whatsapp-web-multidevice" target="_blank" rel="noreferrer">go-whatsapp-web-multidevice</a> milik Anda, sama seperti Syiar Masjid.</>}
      actions={<>{badge}<button type="button" className="btn sm" onClick={() => void state.reload()} aria-label="Muat ulang status">↻</button></>}
    >
      <DataState state={state}>
        {(st) => (
          <div className="stack gap-lg">
            <div className="stack">
              <dl className="kv compact">
                <dt>Status</dt>
                <dd>
                  {st.ok ? <>Terhubung sebagai <b>{jidNumber(st.jid) || st.jid}</b></> : st.error ?? '-'}
                </dd>
                <dt>Device GOWA</dt>
                <dd>
                  {st.legacy ? <span className="muted">GOWA versi lama (tanpa multi-device)</span> : (
                    <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
                      <code>{st.device_id ?? '-'}</code>
                      {st.connection.device_mode === 'manual'
                        ? <Badge tone="purple" sm>dipilih dari server GOWA</Badge>
                        : <Badge tone="gray" sm>otomatis</Badge>}
                      {st.configured && <button type="button" className="btn xs" onClick={() => setPicker(true)}>Ganti device…</button>}
                    </div>
                  )}
                  <div className="small muted">
                    {st.connection.device_mode === 'manual'
                      ? 'Memakai device yang sudah ada di server GOWA. Device ini bisa juga dipakai aplikasi lain (pesan keluar dari nomor yang sama).'
                      : 'Dibuat otomatis khusus aplikasi ini, sehingga tidak bentrok dengan aplikasi lain di server GOWA. Bisa diganti ke device yang sudah ada.'}
                  </div>
                </dd>
              </dl>
              {st.configured && (
                <div className="btn-group">
                  <button type="button" className="btn sm primary" onClick={() => { setErr(null); setMode('qr'); }} disabled={!!busy}>Tautkan dengan scan QR</button>
                  <button type="button" className="btn sm" onClick={() => { setErr(null); setMode('code'); }} disabled={!!busy}>Tautkan dengan kode</button>
                  <button type="button" className="btn sm" disabled={!!busy}
                    onClick={() => void run('reconnect', () => api.post<WhatsAppState>('/whatsapp/reconnect'), 'Perintah sambung ulang dikirim')}>
                    {busy === 'reconnect' && <Spinner sm />} Sambungkan ulang
                  </button>
                  <button type="button" className="btn sm danger-outline" onClick={() => setConfirmLogout(true)} disabled={!!busy}>Putuskan perangkat</button>
                </div>
              )}
              {err && <Callout kind="danger">{err}</Callout>}
              {mode === 'qr' && (
                <QrLogin
                  onClose={() => setMode('none')}
                  onConnected={(fresh) => { state.setData(fresh); setMode('none'); toast.success('WhatsApp terhubung'); }}
                />
              )}
              {mode === 'code' && (
                <CodeLogin
                  onClose={() => setMode('none')}
                  onConnected={(fresh) => { state.setData(fresh); setMode('none'); toast.success('WhatsApp terhubung'); }}
                />
              )}
            </div>

            <ServerForm state={st} onSaved={(fresh) => { state.setData(fresh); toast.success('Koneksi GOWA disimpan'); }} />

            {st.configured && <TestSend />}
          </div>
        )}
      </DataState>

      {confirmLogout && (
        <ConfirmModal
          title="Putuskan perangkat WhatsApp?"
          tone="danger"
          withNote={false}
          confirmLabel="Putuskan"
          description="Perangkat aplikasi ini logout dari WhatsApp. Notifikasi transaksi & alert tidak terkirim (masuk antrean lalu gagal) sampai perangkat ditautkan lagi."
          warning={s?.connection.device_mode === 'manual'
            ? <>Device <code>{s.device_id}</code> dipilih dari server GOWA dan mungkin dipakai aplikasi lain — aplikasi tersebut juga ikut terputus.</>
            : undefined}
          onClose={() => setConfirmLogout(false)}
          onConfirm={async () => {
            state.setData(await api.post<WhatsAppState>('/whatsapp/logout'));
            toast.success('Perangkat WhatsApp diputus');
          }}
        />
      )}
      {picker && s && (
        <DevicePicker
          current={s.device_id}
          onClose={() => setPicker(false)}
          onSaved={(fresh) => {
            state.setData(fresh);
            setPicker(false);
            toast.success(`Device GOWA diganti ke ${fresh.device_id}`);
          }}
        />
      )}
    </Card>
  );
}

const DEVICE_STATE: Record<string, { label: string; tone: 'green' | 'blue' | 'gray' | 'yellow' }> = {
  logged_in: { label: 'Login', tone: 'green' },
  connected: { label: 'Terhubung (belum login)', tone: 'blue' },
  connecting: { label: 'Menghubungkan', tone: 'yellow' },
  disconnected: { label: 'Terputus', tone: 'gray' },
};

/** Pilih device yang sudah ada di server GOWA, ketik ID-nya, atau buat device otomatis baru. */
function DevicePicker({ current, onClose, onSaved }: {
  current: string | null; onClose: () => void; onSaved: (s: WhatsAppState) => void;
}) {
  const list = useApi<WhatsAppServerDevices>('/whatsapp/devices');
  const [selected, setSelected] = useState(current ?? '');
  const [busy, setBusy] = useState<'pick' | 'auto' | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const id = selected.trim();
  const known = list.data?.data.find((d) => d.id === id);

  const save = async (deviceId: string | null) => {
    setBusy(deviceId ? 'pick' : 'auto');
    setErr(null);
    try {
      const next = await api.put<WhatsAppState>('/whatsapp/device', { device_id: deviceId });
      forgetWaGroups();
      onSaved(next);
    } catch (e) {
      setErr(errorMessage(e));
    } finally {
      setBusy(null);
    }
  };

  return (
    <Modal
      title="Pilih device GOWA"
      size="lg"
      onClose={() => { if (!busy) onClose(); }}
      closeOnBackdrop={!busy}
      footer={
        <>
          <button type="button" className="btn ghost" onClick={() => void save(null)} disabled={!!busy}
            title="Buat ID device baru khusus aplikasi ini (btm-…), lalu tautkan lewat Scan QR / Kode">
            {busy === 'auto' && <Spinner sm />} Buat device otomatis baru
          </button>
          <span className="grow" style={{ flex: 1 }} />
          <button type="button" className="btn" onClick={onClose} disabled={!!busy}>Batal</button>
          <button type="button" className="btn primary" onClick={() => void save(id)} disabled={!!busy || !id || id === current}>
            {busy === 'pick' && <Spinner sm />} Gunakan device ini
          </button>
        </>
      }
    >
      <div className="stack">
        <DataState state={list}>
          {(d) => d.legacy ? (
            <Callout kind="warn">Server GOWA ini versi lama (tanpa multi-device) sehingga device tidak bisa dipilih.</Callout>
          ) : d.data.length === 0 ? (
            <Empty>Belum ada device di server GOWA.</Empty>
          ) : (
            <div className="table-wrap">
              <table className="table compact">
                <thead><tr><th /><th>ID device</th><th>Nomor / nama</th><th>Status</th><th>Dibuat</th></tr></thead>
                <tbody>
                  {d.data.map((dev) => {
                    const st = DEVICE_STATE[dev.state] ?? { label: dev.state || '-', tone: 'gray' as const };
                    return (
                      <tr key={dev.id} onClick={() => setSelected(dev.id)} style={{ cursor: 'pointer' }} className={dev.id === id ? 'row-warn' : undefined}>
                        <td><input type="radio" name="gowa-device" aria-label={`Pilih ${dev.id}`} checked={dev.id === id} onChange={() => setSelected(dev.id)} /></td>
                        <td className="mono small">
                          {dev.id}
                          {dev.current && <> <Badge tone="blue" sm>dipakai sekarang</Badge></>}
                        </td>
                        <td className="small">
                          {dev.phone_number ? formatWaRecipient(dev.phone_number) : <span className="muted">belum login</span>}
                          {dev.display_name && <div className="sub">{dev.display_name}</div>}
                        </td>
                        <td><Badge tone={st.tone} sm>{st.label}</Badge></td>
                        <td className="nowrap small">{dateTime(dev.created_at, false)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </DataState>
        <Field label="ID device" htmlFor="gowa-device-id" help="Pilih dari tabel atau ketik ID device yang sudah ada di server GOWA.">
          <input id="gowa-device-id" className="input mono" autoComplete="off" value={selected} onChange={(e) => setSelected(e.target.value)} placeholder="mis. syiar-masjid-1a2b3c" />
        </Field>
        {id && id !== current && !/^btm-/.test(id) && (
          <Callout kind="warn">
            Device <code>{id}</code> {known?.phone_number ? <>({formatWaRecipient(known.phone_number)}) </> : null}mungkin dipakai aplikasi lain.
            Notifikasi BTM akan keluar dari nomor WhatsApp yang sama, dan tombol “Putuskan perangkat” di sini juga memutus aplikasi tersebut.
          </Callout>
        )}
        {known && known.state !== 'logged_in' && id !== current && (
          <Callout kind="info">Device ini belum login. Setelah dipilih, tautkan lewat “Tautkan dengan scan QR” atau “Tautkan dengan kode”.</Callout>
        )}
        {err && <Callout kind="danger">{err}</Callout>}
      </div>
    </Modal>
  );
}

/** Cek status tiap 3 detik selama QR / kode tampil; berhenti saat sudah login. */
function useWaitConnected(active: boolean, onConnected: (s: WhatsAppState) => void) {
  const cb = useRef(onConnected);
  cb.current = onConnected;
  useEffect(() => {
    if (!active) return undefined;
    const t = setInterval(() => {
      api.get<WhatsAppState>('/whatsapp/state').then((s) => { if (s.ok) cb.current(s); }).catch(() => {});
    }, 3000);
    return () => clearInterval(t);
  }, [active]);
}

function QrLogin({ onClose, onConnected }: { onClose: () => void; onConnected: (s: WhatsAppState) => void }) {
  const [qr, setQr] = useState<WhatsAppQr | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [left, setLeft] = useState(0);

  const load = async () => {
    setLoading(true);
    setErr(null);
    try {
      const r = await api.post<WhatsAppQr>('/whatsapp/login/qr');
      setQr(r);
      setLeft(r.duration);
    } catch (e) {
      setErr(errorMessage(e));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { void load(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (left <= 0) return undefined;
    const t = setTimeout(() => setLeft((n) => n - 1), 1000);
    return () => clearTimeout(t);
  }, [left]);
  useWaitConnected(!!qr, onConnected);

  return (
    <div className="card" style={{ padding: 14 }}>
      <div className="row" style={{ alignItems: 'flex-start', gap: 18, flexWrap: 'wrap' }}>
        <div style={{ width: 220, height: 220, display: 'grid', placeItems: 'center', background: '#fff', border: '1px solid var(--border)', borderRadius: 10 }}>
          {loading ? <Spinner /> : qr?.qr_image ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={qr.qr_image} alt="QR login WhatsApp" width={208} height={208} style={{ opacity: left > 0 ? 1 : 0.25 }} />
          ) : <span className="small muted center">{qr?.qr_error ?? 'QR belum tersedia'}</span>}
        </div>
        <div className="stack" style={{ flex: 1, minWidth: 220 }}>
          <b>Scan QR dengan WhatsApp</b>
          <ol className="steps small">
            <li>Buka WhatsApp di HP nomor pengirim notifikasi.</li>
            <li>Ketuk <b>⋮ / Setelan → Perangkat tertaut → Tautkan perangkat</b>.</li>
            <li>Arahkan kamera ke QR ini. Halaman ini otomatis berubah setelah terhubung.</li>
          </ol>
          {qr && <div className="small muted">{left > 0 ? `QR berlaku ${left} detik lagi` : 'QR kedaluwarsa — muat ulang.'}</div>}
          {err && <Callout kind="danger">{err}</Callout>}
          <div className="btn-group">
            <button type="button" className="btn sm" onClick={() => void load()} disabled={loading}>{loading && <Spinner sm />} Muat ulang QR</button>
            <button type="button" className="btn sm ghost" onClick={onClose}>Tutup</button>
          </div>
        </div>
      </div>
    </div>
  );
}

function CodeLogin({ onClose, onConnected }: { onClose: () => void; onConnected: (s: WhatsAppState) => void }) {
  const [phone, setPhone] = useState('');
  const [code, setCode] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const preview = parseWaRecipients(phone);

  const submit = async () => {
    if (preview.valid.length !== 1 || preview.invalid.length || preview.valid[0].includes('@')) {
      setErr('Isi satu nomor WhatsApp, contoh 081234567890');
      return;
    }
    setBusy(true);
    setErr(null);
    try {
      const r = await api.post<{ pair_code: string }>('/whatsapp/login/code', { phone });
      setCode(r.pair_code);
    } catch (e) {
      setErr(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  useWaitConnected(!!code, onConnected);

  return (
    <div className="card" style={{ padding: 14 }}>
      {!code ? (
        <div className="stack">
          <Field label="Nomor WhatsApp yang akan ditautkan" htmlFor="wa-pair-phone" help="Otomatis dikonversi ke format internasional (62…)">
            <input id="wa-pair-phone" className="input" inputMode="tel" placeholder="081234567890" value={phone} autoFocus
              onChange={(e) => setPhone(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') void submit(); }} />
          </Field>
          <WaRecipientPreview value={phone} />
          {err && <Callout kind="danger">{err}</Callout>}
          <div className="btn-group">
            <button type="button" className="btn sm primary" onClick={() => void submit()} disabled={busy}>{busy && <Spinner sm />} Minta kode</button>
            <button type="button" className="btn sm ghost" onClick={onClose}>Tutup</button>
          </div>
        </div>
      ) : (
        <div className="stack">
          <div className="pairing-code">{code}</div>
          <ol className="steps small">
            <li>Di HP tersebut buka <b>WhatsApp → Perangkat tertaut → Tautkan perangkat</b>.</li>
            <li>Pilih <b>Tautkan dengan nomor telepon saja</b>.</li>
            <li>Masukkan kode di atas. Halaman ini otomatis berubah setelah terhubung.</li>
          </ol>
          <div className="btn-group">
            <button type="button" className="btn sm" onClick={() => setCode(null)}>Minta kode baru</button>
            <button type="button" className="btn sm ghost" onClick={onClose}>Tutup</button>
          </div>
        </div>
      )}
    </div>
  );
}

function ServerForm({ state, onSaved }: { state: WhatsAppState; onSaved: (s: WhatsAppState) => void }) {
  const c = state.connection;
  const [baseUrl, setBaseUrl] = useState(c.base_url);
  const [username, setUsername] = useState(c.username);
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const changed = baseUrl.trim() !== c.base_url || username.trim() !== c.username || password !== '';

  const save = async () => {
    const url = baseUrl.trim();
    if (url && !/^https?:\/\/\S+$/i.test(url)) {
      setErr('URL server GOWA harus diawali http:// atau https://');
      return;
    }
    setBusy(true);
    setErr(null);
    try {
      const body: Record<string, string> = { base_url: url, username: username.trim() };
      if (password) body.password = password;
      const fresh = await api.put<WhatsAppState>('/whatsapp/connection', body);
      setPassword('');
      setBaseUrl(fresh.connection.base_url);
      setUsername(fresh.connection.username);
      onSaved(fresh);
    } catch (e) {
      setErr(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const src = (k: keyof typeof c.source) => SOURCE_LABEL[c.source[k]];
  return (
    <div className="stack">
      <div className="label">Server GOWA</div>
      <div className="form-grid">
        <Field label="URL server GOWA" htmlFor="gowa-url" className="full" help={<>Mis. https://wa.domain-anda.com · {src('base_url')}</>}>
          <input id="gowa-url" className="input" type="url" placeholder="https://wa.domain-anda.com" autoComplete="off" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} />
        </Field>
        <Field label="Username Basic Auth" htmlFor="gowa-user" help={src('username')}>
          <input id="gowa-user" className="input" autoComplete="off" value={username} onChange={(e) => setUsername(e.target.value)} />
        </Field>
        <Field label="Password Basic Auth" htmlFor="gowa-pass"
          help={c.password_set ? `Tersimpan (${src('password')}) — kosongkan bila tidak diganti` : 'Belum diatur'}>
          <input id="gowa-pass" className="input" type="password" autoComplete="new-password" placeholder={c.password_set ? '••••••••' : ''}
            value={password} onChange={(e) => setPassword(e.target.value)} />
        </Field>
      </div>
      <div className="small muted">Password tidak pernah ditampilkan kembali dan tidak dicatat di audit log.</div>
      {err && <Callout kind="danger">{err}</Callout>}
      <div>
        <button type="button" className="btn sm primary" onClick={() => void save()} disabled={busy || !changed}>{busy && <Spinner sm />} Simpan & tes koneksi</button>
      </div>
    </div>
  );
}

function TestSend() {
  const toast = useToast();
  const [to, setTo] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<WhatsAppTestResult | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const names = useWaGroupNames(!!result?.results.some((r) => isGroup(r.recipient)));

  const send = async () => {
    setBusy(true);
    setErr(null);
    setResult(null);
    try {
      const r = await api.post<WhatsAppTestResult>('/whatsapp/test', to.trim() ? { to } : {});
      setResult(r);
      if (r.ok) toast.success(`Pesan uji terkirim ke ${r.results.length} tujuan`);
    } catch (e) {
      setErr(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="stack">
      <div className="label">Uji kirim</div>
      <Field label="Nomor / grup uji (opsional)" htmlFor="wa-test-to" help="Kosongkan untuk mengirim ke semua tujuan di bawah. Pisahkan beberapa nomor dengan koma.">
        <WaRecipientsInput id="wa-test-to" value={to} onChange={setTo} canPickGroups />
      </Field>
      <div>
        <button type="button" className="btn sm" onClick={() => void send()} disabled={busy}>{busy ? <Spinner sm /> : '📨'} Kirim pesan uji</button>
      </div>
      {err && <Callout kind="danger">{err}</Callout>}
      {result && (
        <Callout kind={result.ok ? 'success' : 'danger'} title={result.ok ? 'Pesan uji terkirim' : 'Sebagian / semua gagal'}>
          <ul className="steps small">
            {result.results.map((r) => (
              <li key={r.recipient}>{recipientLabel(r.recipient, names)}: {r.ok ? '✓ terkirim' : `✕ ${r.error}`}</li>
            ))}
          </ul>
        </Callout>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ log pesan

export function WhatsAppMessagesCard({ isAdmin, transactionId, title = 'Riwayat pesan WhatsApp' }: {
  isAdmin: boolean; transactionId?: string; title?: string;
}) {
  const toast = useToast();
  const [status, setStatus] = useState('');
  const [kind, setKind] = useState('');
  const [page, setPage] = useState(1);
  const list = useApi<Paged<WhatsAppMessage>>('/whatsapp/messages', {
    status: status || undefined, kind: kind || undefined, transaction_id: transactionId, page, page_size: transactionId ? 50 : 25,
  }, { poll: true });
  const [retrying, setRetrying] = useState<string | null>(null);
  const names = useWaGroupNames(isAdmin && !!list.data?.data.some((m) => isGroup(m.recipient)));

  const retry = async (m: WhatsAppMessage) => {
    setRetrying(m.id);
    try {
      await api.post(`/whatsapp/messages/${m.id}/retry`);
      toast.success(`Pesan ke ${recipientLabel(m.recipient, names)} dijadwalkan ulang`);
      setTimeout(() => void list.reload(), 1500);
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setRetrying(null);
    }
  };

  return (
    <Card
      title={title}
      flush
      actions={
        <>
          {!transactionId && (
            <>
              <select className="select sm" style={{ width: 'auto' }} value={kind} onChange={(e) => { setKind(e.target.value); setPage(1); }} aria-label="Filter jenis">
                <option value="">Semua jenis</option>
                {Object.entries(WA_KIND).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
              </select>
              <select className="select sm" style={{ width: 'auto' }} value={status} onChange={(e) => { setStatus(e.target.value); setPage(1); }} aria-label="Filter status">
                <option value="">Semua status</option>
                {Object.entries(WA_STATUS).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}
              </select>
            </>
          )}
          <button type="button" className="btn sm" onClick={() => void list.reload()} aria-label="Muat ulang">↻</button>
        </>
      }
    >
      <DataState state={list} isEmpty={(d) => d.data.length === 0} empty={transactionId ? 'Tidak ada notifikasi WhatsApp untuk transaksi ini.' : 'Belum ada pesan WhatsApp.'}>
        {(d) => (
          <>
            <div className="table-wrap">
              <table className="table compact">
                <thead>
                  <tr><th>Dibuat</th>{!transactionId && <th>Jenis</th>}<th>Tujuan</th><th>Status</th><th className="num">Percobaan</th><th>Terkirim / berikutnya</th><th>Error terakhir</th><th>Pesan</th><th /></tr>
                </thead>
                <tbody>
                  {d.data.map((m) => (
                    <tr key={m.id} className={m.status === 'DEAD' ? 'row-bad' : m.status === 'FAILED' ? 'row-warn' : undefined}>
                      <td className="nowrap num">{dateTime(m.created_at)}</td>
                      {!transactionId && (
                        <td className="small">
                          {WA_KIND[m.kind] ?? m.kind}
                          {m.transaction_id && m.transaction_code && <div className="sub"><Link href={routes.transaction(m.transaction_id)}>{m.transaction_code}</Link></div>}
                        </td>
                      )}
                      <td className="nowrap small mono" title={m.recipient}>{recipientLabel(m.recipient, names)}</td>
                      <td><WaStatusBadge status={m.status} /></td>
                      <td className="num">{m.attempts}/{m.max_attempts}</td>
                      <td className="nowrap small">{m.sent_at ? <>✓ {dateTime(m.sent_at)}</> : m.status === 'DEAD' ? '-' : dateTime(m.next_attempt_at)}</td>
                      <td className="small text-red break" style={{ maxWidth: 240 }}>{m.last_error ?? ''}</td>
                      <td className="json-cell">
                        <details>
                          <summary className="small">lihat</summary>
                          <pre className="small" style={{ whiteSpace: 'pre-wrap', maxWidth: 320 }}>{m.message}</pre>
                        </details>
                      </td>
                      <td>
                        {isAdmin && ['FAILED', 'DEAD', 'PENDING'].includes(m.status) && m.kind !== 'test' && (
                          <button type="button" className="btn xs" disabled={retrying === m.id} onClick={() => void retry(m)}>{retrying === m.id ? <Spinner sm /> : 'Kirim ulang'}</button>
                        )}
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
    </Card>
  );
}
