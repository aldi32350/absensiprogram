/**
 * dev/test.js — Automated integration test lokal (tanpa dependensi npm).
 * Jalankan: node --test dev/test.js
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');

const PORT = 18787;
const BASE_URL = `http://127.0.0.1:${PORT}`;
let tmpDir;
let proc;

async function waitForServer(timeoutMs = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${BASE_URL}/healthz`);
      if (res.ok && (await res.text()) === 'ok') return;
    } catch (_) {}
    await new Promise(r => setTimeout(r, 150));
  }
  throw new Error('Server gagal siap dalam ' + timeoutMs + ' ms');
}

async function callApiRaw(fn, ...args) {
  const res = await fetch(`${BASE_URL}/api/${fn}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(args)
  });
  return { status: res.status, headers: res.headers, json: await res.json() };
}

async function callApi(fn, ...args) {
  const { json } = await callApiRaw(fn, ...args);
  if (json.__error) throw new Error('Server error: ' + json.__error);
  return json.result;
}

describe('Absensi Jamaah — Integration Test Lokal (Tahap 1)', () => {
  let adminToken = '';
  let petugasToken = '';
  let pendataanToken = '';
  let fasilToken = '';
  let sesiId = '';

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'absensi-test-'));
    proc = spawn(process.execPath, [path.join(__dirname, 'server.js')], {
      env: {
        ...process.env,
        NODE_ENV: 'production',
        PORT: String(PORT),
        DATA_DIR: tmpDir,
        APP_URL: BASE_URL
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    await waitForServer();
  });

  after(() => {
    if (proc && !proc.killed) proc.kill('SIGTERM');
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('1. HTTP, Gzip Compression & Security Allowlist (mode production)', async () => {
    const hz = await fetch(`${BASE_URL}/healthz`);
    assert.equal(hz.status, 200);
    assert.equal(await hz.text(), 'ok');

    const page = await fetch(`${BASE_URL}/?page=admin`, {
      headers: { 'Accept-Encoding': 'gzip' }
    });
    assert.equal(page.status, 200);
    assert.equal(page.headers.get('content-encoding'), 'gzip');
    assert.match(String(page.headers.get('vary')), /Accept-Encoding/i);
    const html = await page.text();
    assert.match(html, /Absensi Jamaah/);

    const r1 = await callApiRaw('setupAll');
    assert.ok(r1.json.__error, 'setupAll harus ditolak di mode production');

    const r2 = await callApiRaw('readAll_', 'ADMIN');
    assert.ok(r2.json.__error, 'fungsi berakhiran _ harus ditolak');

    const devRoute = await fetch(`${BASE_URL}/__dev/run/setupAll`);
    assert.equal(devRoute.status, 404);
  });

  it('2. Autentikasi & RBAC (4 Peran: admin, petugas, pendataan, fasilitator)', async () => {
    const failLogin = await callApi('login', 'admin', 'salah');
    assert.equal(failLogin.ok, false);

    const adm = await callApi('login', 'admin', 'admin123');
    assert.equal(adm.ok, true);
    assert.equal(adm.data.role, 'admin');
    adminToken = adm.data.token;

    const ptg = await callApi('login', 'petugas1', '1234');
    assert.equal(ptg.ok, true);
    assert.equal(ptg.data.role, 'petugas');
    petugasToken = ptg.data.token;

    const savePendataan = await callApi('savePetugas', adminToken, {
      nama: 'Petugas Data Uji',
      username: 'pendataan_uji',
      password: '1234',
      jenis: 'pendataan',
      status: 'Aktif'
    });
    assert.equal(savePendataan.ok, true);

    const saveFasilUser = await callApi('savePetugas', adminToken, {
      nama: 'Fasil Uji',
      username: 'fasil_uji',
      password: '1234',
      jenis: 'fasilitator',
      status: 'Aktif'
    });
    assert.equal(saveFasilUser.ok, true);

    const lPendataan = await callApi('login', 'pendataan_uji', '1234');
    assert.equal(lPendataan.ok, true);
    assert.equal(lPendataan.data.role, 'pendataan');
    pendataanToken = lPendataan.data.token;

    const lFasil = await callApi('login', 'fasil_uji', '1234');
    assert.equal(lFasil.ok, true);
    assert.equal(lFasil.data.role, 'fasilitator');
    fasilToken = lFasil.data.token;

    // Penolakan akses silang (RBAC)
    const r1 = await callApi('listPetugas', petugasToken);
    assert.equal(r1.ok, false);
    assert.equal(r1.code, 'FORBIDDEN');

    const r2 = await callApi('listPetugas', pendataanToken);
    assert.equal(r2.ok, false);
    assert.equal(r2.code, 'FORBIDDEN');

    const r3 = await callApi('listJamaah', fasilToken);
    assert.equal(r3.ok, false);
    assert.equal(r3.code, 'FORBIDDEN');
  });

  it('3. Konsistensi Cache, CRUD Jamaah & Import Upsert (Anti Stale-Cache)', async () => {
    const initial = await callApi('listJamaah', adminToken);
    assert.equal(initial.ok, true);
    assert.equal(initial.data.rows.length, 20);

    const created = await callApi('saveJamaah', adminToken, {
      nama: 'Jamaah Uji Satu',
      jenis_kelamin: 'L',
      desa: 'Cibinong',
      no_hp: '081234567890'
    });
    assert.equal(created.ok, true);
    assert.equal(created.data.id_jamaah, 'MIM-0001');

    const afterCreate = await callApi('listJamaah', adminToken);
    assert.equal(afterCreate.ok, true);
    assert.equal(afterCreate.data.rows.length, 21);
    assert.ok(afterCreate.data.rows.some(j => j.id_jamaah === 'MIM-0001' && j.desa === 'Cibinong'));

    const edited = await callApi('saveJamaah', adminToken, {
      id_jamaah: 'MIM-0001',
      nama: 'Jamaah Uji Satu',
      jenis_kelamin: 'L',
      desa: 'Bojong',
      no_hp: '081234567890'
    });
    assert.equal(edited.ok, true);

    const afterEdit = await callApi('listJamaah', adminToken);
    assert.ok(afterEdit.data.rows.some(j => j.id_jamaah === 'MIM-0001' && j.desa === 'Bojong'));

    const imp = await callApi('importJamaah', adminToken, [
      { id_jamaah: 'MIM-0001', nama: 'Jamaah Uji Satu', jenis_kelamin: 'L', desa: 'Bojong Baru' },
      { nama: 'Jamaah Import Baru', jenis_kelamin: 'P', desa: 'Depok' }
    ]);
    assert.equal(imp.ok, true);
    assert.equal(imp.data.updated, 1);
    assert.equal(imp.data.added, 1);

    const afterImport = await callApi('listJamaah', adminToken);
    assert.equal(afterImport.data.rows.length, 22);
    assert.ok(afterImport.data.rows.some(j => j.id_jamaah === 'MIM-0001' && j.desa === 'Bojong Baru'));
  });

  it('4. Konsistensi Direct-Write Cache (Profil & Fasilitator)', async () => {
    const prof = await callApi('simpanProfil', adminToken, {
      nama_yayasan: 'Yayasan Uji MMB',
      instagram: '@mmb_uji'
    });
    assert.equal(prof.ok, true);
    assert.equal(prof.data.nama_yayasan, 'Yayasan Uji MMB');
    assert.equal(prof.data.instagram, 'mmb_uji');

    const pub = await callApi('getProfilPublik');
    assert.equal(pub.ok, true);
    assert.equal(pub.data.nama_yayasan, 'Yayasan Uji MMB');

    const fasilList = await callApi('listPetugas', adminToken);
    const fUser = fasilList.data.rows.find(p => p.username === 'fasil_uji');
    assert.ok(fUser);

    const kelas = await callApi('saveFasilitator', adminToken, {
      anggota_1: fUser.id_petugas,
      kelas: "Iqro' 1",
      kategori: 'Ibu & Bapak',
      status: 'Aktif'
    });
    assert.equal(kelas.ok, true);

    const atur = await callApi('aturFasilitatorJamaah', adminToken, ['MIM-0001'], kelas.data.nama);
    assert.equal(atur.ok, true);
    assert.equal(atur.data.diubah, 1);

    const fHome = await callApi('fasilitatorHome', fasilToken, '');
    assert.equal(fHome.ok, true);
    assert.ok(fHome.data.rows.some(j => j.id_jamaah === 'MIM-0001'));
  });

  it('5. Alur Absensi Lengkap (Buka Sesi -> Hadir -> Duplikat -> Selesai/Hadiah -> Tutup Sesi Alpa)', async () => {
    const home = await callApi('petugasHome', petugasToken);
    assert.equal(home.ok, true);
    const mimProg = home.data.programs.find(p => p.nama_program.indexOf('MIM') !== -1);
    assert.ok(mimProg);
    sesiId = mimProg.sesi[0].id_sesi;

    const abs1 = await callApi('catatAbsensi', petugasToken, sesiId, [
      { client_id: 'c1', id_jamaah: 'MIM-0001', status: 'Hadir', metode: 'Scan Kamera' }
    ]);
    assert.equal(abs1.ok, true);
    assert.equal(abs1.data[0].result, 'ok');
    assert.equal(abs1.data[0].status, 'Hadir');

    const absDup = await callApi('catatAbsensi', petugasToken, sesiId, [
      { client_id: 'c2', id_jamaah: 'MIM-0001', status: 'Hadir', metode: 'Scan Kamera' }
    ]);
    assert.equal(absDup.ok, true);
    assert.equal(absDup.data[0].result, 'dup');

    const selBelum = await callApi('catatSelesai', petugasToken, sesiId, [
      { client_id: 's1', id_jamaah: 'DMY-0005', metode: 'Scan Kamera' }
    ]);
    assert.equal(selBelum.ok, true);
    assert.equal(selBelum.data[0].result, 'belum_hadir');

    const selOk = await callApi('catatSelesai', petugasToken, sesiId, [
      { client_id: 's2', id_jamaah: 'MIM-0001', metode: 'Scan Kamera' }
    ]);
    assert.equal(selOk.ok, true);
    assert.equal(selOk.data[0].result, 'ok');

    const selDup = await callApi('catatSelesai', petugasToken, sesiId, [
      { client_id: 's3', id_jamaah: 'MIM-0001', metode: 'Scan Kamera' }
    ]);
    assert.equal(selDup.ok, true);
    assert.equal(selDup.data[0].result, 'dup');

    const tutup = await callApi('tutupSesi', petugasToken, sesiId);
    assert.equal(tutup.ok, true);
    assert.ok(tutup.data.alpa > 0);
  });

  it('6. Dashboard & Koreksi Rekap', async () => {
    const dash = await callApi('getDashboardSummary', adminToken, {});
    assert.equal(dash.ok, true);
    assert.ok(dash.data.kpi);
    assert.ok(dash.data.kpi.total >= 20);
    const kpi = dash.data.kpi;
    assert.equal(kpi.istiqomah, kpi.daftar.istiqomah.length);
    assert.equal(kpi.istiqomah, kpi.daftar.aktif.filter(x => x[3] / kpi.pertemuan >= 0.75).length, 'istiqomah = aktif dan hadir minimal 75% pertemuan');

    const rek1 = await callApi('rekapSesi', adminToken, sesiId);
    assert.equal(rek1.ok, true);
    const alpaRow = rek1.data.rows.find(r => r.status === 'Alpa');
    assert.ok(alpaRow, 'Harus ada jamaah berstatus Alpa setelah tutup sesi');

    const kor = await callApi('koreksiAbsensi', adminToken, alpaRow.id_absensi, 'Izin', 'Ada keperluan keluarga');
    assert.equal(kor.ok, true);

    const rek2 = await callApi('rekapSesi', adminToken, sesiId);
    const updatedRow = rek2.data.rows.find(r => r.id_absensi === alpaRow.id_absensi);
    assert.equal(updatedRow.status, 'Izin');
  });

  it('7. Kriteria (Ibu-ibu/Bapak-bapak/Remaja/Anak-anak) & Kode Unik (Bin/Binti)', async () => {
    const jIbu = await callApi('saveJamaah', adminToken, {
      nama: 'Siti Fatimah',
      jenis_kelamin: 'P',
      desa: 'Cibinong',
      kriteria: 'Ibu-ibu',
      kode_unik: 'binti Hasan'
    });
    assert.equal(jIbu.ok, true);
    assert.equal(jIbu.data.kriteria, 'Ibu-ibu');
    assert.equal(jIbu.data.kode_unik, 'binti Hasan');

    const jBad = await callApi('saveJamaah', adminToken, {
      nama: 'Tes Invalid',
      jenis_kelamin: 'L',
      kriteria: 'Ngawur'
    });
    assert.equal(jBad.ok, false);

    const impKr = await callApi('importJamaah', adminToken, [
      { nama: 'Ahmad Rifai', jenis_kelamin: 'L', desa: 'Depok', kriteria: 'bapak', kode_unik: 'bin Umar' },
      { nama: 'Remaja Uji', jenis_kelamin: 'L', desa: 'Depok', kriteria: 'remaja' }
    ]);
    assert.equal(impKr.ok, true);
    assert.equal(impKr.data.added, 2);

    const list = await callApi('listJamaah', adminToken);
    const foundIbu = list.data.rows.find(j => j.id_jamaah === jIbu.data.id_jamaah);
    const foundBpk = list.data.rows.find(j => j.nama === 'Ahmad Rifai');
    assert.equal(foundIbu.kriteria, 'Ibu-ibu');
    assert.equal(foundIbu.kode_unik, 'binti Hasan');
    assert.equal(foundBpk.kriteria, 'Bapak-bapak');
    assert.equal(foundBpk.kode_unik, 'bin Umar');
    assert.equal(list.data.rows.find(j => j.nama === 'Remaja Uji').kriteria, 'Remaja');

    const sd = await callApi('getSesiData', petugasToken, sesiId);
    assert.equal(sd.ok, true);
    const rowIbu = sd.data.jamaah.find(r => r[0] === jIbu.data.id_jamaah);
    assert.equal(rowIbu[18], 'Ibu-ibu');
    assert.equal(rowIbu[19], 'binti Hasan');

    const home = await callApi('petugasHome', petugasToken);
    const mimProg = home.data.programs.find(p => p.nama_program.indexOf('MIM') !== -1);
    const rekPt = await callApi('rekapPertemuan', adminToken, mimProg.id_program, sesiId);
    assert.equal(rekPt.ok, true);
    assert.ok('ibu' in rekPt.data.rows[0]);
    assert.ok('bapak' in rekPt.data.rows[0]);
    assert.ok('anak' in rekPt.data.rows[0]);
    assert.ok('rataIbu' in rekPt.data.kpi);
    assert.ok('rataBapak' in rekPt.data.kpi);
    assert.ok('rataAnak' in rekPt.data.kpi);
  });

  it('8. Input Manual Nomor Barcode oleh Petugas (Prefix MIM- Otomatis)', async () => {
    const ptg2Login = await callApi('login', 'petugas2', '1234');
    assert.equal(ptg2Login.ok, true);
    const ptg2Token = ptg2Login.data.token;

    const home2 = await callApi('petugasHome', ptg2Token);
    const botram = home2.data.programs.find(p => p.nama_program.indexOf('Botram') !== -1);
    assert.ok(botram);

    const buka = await callApi('bukaSesiHariIni', ptg2Token, botram.id_program);
    assert.equal(buka.ok, true);
    const sesiBotram = buka.data.id_sesi;

    // 1. Petugas scan daftar dengan no_urut '350' -> 'MIM-0350'
    const d1 = await callApi('daftarJamaahPetugas', ptg2Token, sesiBotram, {
      nama: 'Jamaah Manual 350',
      jenis_kelamin: 'L',
      no_urut: '350'
    }, false);
    assert.equal(d1.ok, true);
    assert.equal(d1.data.jamaah[0], 'MIM-0350');

    // 2. Petugas scan daftar dengan no_urut '1250' -> 'MIM-1250'
    const d2 = await callApi('daftarJamaahPetugas', ptg2Token, sesiBotram, {
      nama: 'Jamaah Manual 1250',
      jenis_kelamin: 'P',
      no_urut: '1250'
    }, false);
    assert.equal(d2.ok, true);
    assert.equal(d2.data.jamaah[0], 'MIM-1250');

    // 3. Duplikat '0350' -> ditolak
    const dDup = await callApi('daftarJamaahPetugas', ptg2Token, sesiBotram, {
      nama: 'Jamaah Duplikat',
      jenis_kelamin: 'L',
      no_urut: '0350'
    }, false);
    assert.equal(dDup.ok, false);
    assert.match(dDup.error, /MIM-0350/);
    assert.match(dDup.error, /sudah dipakai/);

    // 4. Non-angka / nol -> ditolak
    const dAbc = await callApi('daftarJamaahPetugas', ptg2Token, sesiBotram, {
      nama: 'Jamaah Invalid',
      jenis_kelamin: 'L',
      no_urut: 'ABC'
    }, false);
    assert.equal(dAbc.ok, false);

    const dZero = await callApi('daftarJamaahPetugas', ptg2Token, sesiBotram, {
      nama: 'Jamaah Nol',
      jenis_kelamin: 'L',
      no_urut: '0000'
    }, false);
    assert.equal(dZero.ok, false);

    // 5. Kosong -> otomatis berikutnya ('MIM-1251')
    const dAuto = await callApi('daftarJamaahPetugas', ptg2Token, sesiBotram, {
      nama: 'Jamaah Auto Next',
      jenis_kelamin: 'P',
      no_urut: ''
    }, false);
    assert.equal(dAuto.ok, true);
    assert.equal(dAuto.data.jamaah[0], 'MIM-1251');

    // 6. Petugas Pendataan tambah & edit dengan no_urut
    const pAdd = await callApi('saveJamaah', pendataanToken, {
      nama: 'Pendataan Manual 420',
      jenis_kelamin: 'L',
      no_urut: '420'
    });
    assert.equal(pAdd.ok, true);
    assert.equal(pAdd.data.id_jamaah, 'MIM-0420');

    const pEdit = await callApi('saveJamaah', pendataanToken, {
      id_jamaah: 'MIM-0420',
      nama: 'Pendataan Manual 420',
      jenis_kelamin: 'L',
      no_urut: '425'
    });
    assert.equal(pEdit.ok, true);
    assert.equal(pEdit.data.id_jamaah, 'MIM-0425');

    const listAfter = await callApi('listJamaah', pendataanToken);
    assert.ok(!listAfter.data.rows.some(j => j.id_jamaah === 'MIM-0420'));
    assert.ok(listAfter.data.rows.some(j => j.id_jamaah === 'MIM-0425'));

    // 7. Petugas Pendataan bentrok dengan MIM-0350 -> ditolak
    const pDup = await callApi('saveJamaah', pendataanToken, {
      id_jamaah: 'MIM-0425',
      nama: 'Pendataan Manual 420',
      jenis_kelamin: 'L',
      no_urut: '350'
    });
    assert.equal(pDup.ok, false);

    // 8. Petugas Pendataan bypass no_jamaah_baru tanpa no_urut -> ditolak
    const pBypass = await callApi('saveJamaah', pendataanToken, {
      id_jamaah: 'MIM-0425',
      nama: 'Pendataan Manual 420',
      jenis_kelamin: 'L',
      no_jamaah_baru: 'CUSTOM-999'
    });
    assert.equal(pBypass.ok, false);
  });

  it('9. Data Gambaran Besar & Keaktifan Jamaah (dataKehadiran)', async () => {
    const r = await callApi('dataKehadiran', adminToken);
    assert.equal(r.ok, true);
    const d = r.data;
    assert.equal(d.hadir.length, d.jamaah.length);

    const iSesi = d.sesi.findIndex(s => s[0] === sesiId);
    const iUji = d.jamaah.findIndex(j => j[0] === 'MIM-0001');
    assert.ok(iSesi >= 0 && iUji >= 0);
    assert.deepEqual(d.hadir[iUji].filter(i => i === iSesi), [iSesi], 'hadir di sesi uji tercatat tepat satu kali');

    // Jumlah hadir per sesi harus sama dengan rekap per sesi (Izin/Alpa tidak ikut).
    const rek = await callApi('rekapSesi', adminToken, sesiId);
    assert.equal(d.hadir.filter(h => h.includes(iSesi)).length, rek.data.ringkas.Hadir);

    for (const tok of [petugasToken, pendataanToken, fasilToken]) {
      const x = await callApi('dataKehadiran', tok);
      assert.equal(x.ok, false);
      assert.equal(x.code, 'FORBIDDEN');
    }
  });

  it('10. Sesi Lalu Belum Ditutup (Petugas H+) & Absen Susulan Admin', async () => {
    const home = await callApi('petugasHome', petugasToken);
    const mimProg = home.data.programs.find(p => p.nama_program.indexOf('MIM') !== -1);
    assert.ok(mimProg);

    const sesiLalu = await callApi('saveSesi', adminToken, {
      id_program: mimProg.id_program,
      tanggal: '2026-01-01',
      jam_mulai: '08:00',
      keterangan: 'Pertemuan uji belum selesai',
      status: 'Dibuka'
    });
    assert.equal(sesiLalu.ok, true);

    const homeAfter = await callApi('petugasHome', petugasToken);
    const mimAfter = homeAfter.data.programs.find(p => p.id_program === mimProg.id_program);
    const found = mimAfter.sesi.find(s => s.id_sesi === sesiLalu.data.id_sesi);
    assert.ok(found, 'pertemuan lalu yang belum selesai harus tampil di petugasHome');
    assert.equal(found.tanggal, '2026-01-01');
    assert.equal(found.status, 'Dibuka');

    const absSusulanPtg = await callApi('catatAbsensi', petugasToken, sesiLalu.data.id_sesi, [
      { client_id: 'hplus1', id_jamaah: 'MIM-0001', status: 'Hadir', metode: 'Manual' }
    ]);
    assert.equal(absSusulanPtg.ok, true);
    assert.equal(absSusulanPtg.data[0].result, 'ok');

    const absSusulanAdm = await callApi('tandaiAbsensiAdmin', adminToken, sesiLalu.data.id_sesi, 'DMY-0002', 'Hadir', 'Susulan H+1');
    assert.equal(absSusulanAdm.ok, true);

    const rekLalu = await callApi('rekapSesi', adminToken, sesiLalu.data.id_sesi);
    assert.equal(rekLalu.ok, true);
    assert.ok(rekLalu.data.rows.some(r => r.id_jamaah === 'MIM-0001' && r.status === 'Hadir'));
    assert.ok(rekLalu.data.rows.some(r => r.id_jamaah === 'DMY-0002' && r.status === 'Hadir'));
  });
});
