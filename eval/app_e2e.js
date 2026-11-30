// Uji ujung-ke-ujung tampilan SiLengkap (web/) di Chromium — semua jaringan ditiru.
//   node eval/app_e2e.js            (butuh paket `playwright` + Chromium)
// Menguji: riwayat & simpanan, ekspor berkas, tanya isi video, cari berita, Whisper (file), Kripto Top 100.
"use strict";
const assert = require("assert");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { chromium } = require("playwright");

const WEB = path.join(__dirname, "..", "web");
const LLM = "https://llm.test";
const now = Date.now() / 1000;
const shots = process.env.SHOTS || "";

// ------------------------------------------------------------------ data tiruan
const story = (title, link, extra = {}) => ({ title, link, source: "Kompas", sources: ["Kompas"], credibleSources: ["Kompas"], credible: true, verified: false,
  ts: now - 600, time: "10 mnt lalu", excerpt: "Cuplikan " + title, related: [], tags: [], category: "lainnya", score: 1, explain: "", ...extra });
const FILES = {
  manifest: { updatedAt: now, llm: { url: LLM }, stories: {}, hoaxClaims: 3, learning: {} },
  knowledge: { updatedAt: now, docs: [
    { t: "Harga beras naik di Jakarta", x: "Harga beras medium naik 5 persen di pasar induk.", s: "Kompas", l: "https://k/beras", ts: now - 3600, k: "berita", c: "", v: 1 },
    { t: "Timnas menang 2-0 atas Vietnam", x: "Gol dicetak di babak kedua.", s: "Detik", l: "https://d/timnas", ts: now - 7200, k: "berita", c: "", v: 0 },
    { t: "IHSG ditutup menguat", x: "Saham perbankan naik, harga beras tidak berpengaruh.", s: "Kontan", l: "https://k/ihsg", ts: now - 600, k: "finansial", c: "Saham", v: 1 },
    { t: "OpenAI rilis model baru", x: "Model AI baru lebih cepat.", s: "Tempo", l: "https://t/ai", ts: now - 300, k: "teknologi", c: "AI", v: 0 },
  ] },
  utama: { updatedAt: now, categories: [], sections: {
    nasional: { hot: [story("DPR sahkan RUU pendidikan", "https://k/dpr", { verified: true, credibleSources: ["Kompas", "Tempo", "Antara"] })], list: [story("Banjir di Semarang", "https://k/banjir")], stats: { verified: 1, credible: 2, hoaxFiltered: 0 } },
    internasional: { hot: [], list: [], stats: { verified: 0, credible: 0 } } } },
  crypto: { updatedAt: now - 1200, source: "CoinGecko", usdIdr: 16000, coins: [
    { id: "bitcoin", sym: "BTC", name: "Bitcoin (cadangan)", img: null, rank: 1, price: 70000, mcap: 1.4e12, vol: 3e10, ch24h: 1, ch7d: 2, spark: [1, 2, 3] }] },
};
const coin = (i) => ({ id: i === 0 ? "bitcoin" : "coin" + i, symbol: i === 0 ? "btc" : "c" + i, name: i === 0 ? "Bitcoin" : "Koin " + i, image: null,
  market_cap_rank: i + 1, current_price: i === 0 ? 74007.12 : 100 / (i + 1), market_cap: 1e12 / (i + 1), total_volume: 1e9 * ((i * 7) % 13 + 1),
  high_24h: 75000, low_24h: 73000, price_change_percentage_1h_in_currency: 0.1, price_change_percentage_24h_in_currency: i === 5 ? 25 : i === 9 ? -18 : (i % 5) - 2,
  price_change_percentage_7d_in_currency: -3, circulating_supply: 19.9e6, max_supply: 21e6, ath: 126000, ath_change_percentage: -41.2,
  sparkline_in_7d: { price: Array.from({ length: 168 }, (_, k) => 100 + Math.sin(k / 10) * 5) } });
const MARKETS = Array.from({ length: 100 }, (_, i) => coin(i));

function tone(seconds, rate = 16000) {
  const n = seconds * rate, b = Buffer.alloc(44 + n * 2);
  b.write("RIFF", 0); b.writeUInt32LE(36 + n * 2, 4); b.write("WAVEfmt ", 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write("data", 36); b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(4000 * Math.sin((2 * Math.PI * 300 * i) / rate)), 44 + i * 2);
  return b;
}

(async () => {
  const server = http.createServer((req, res) => {
    const f = path.join(WEB, decodeURIComponent(req.url.split("?")[0]).replace(/^\/+/, "") || "index.html");
    if (!f.startsWith(WEB) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); res.end(); return; }
    const type = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".png": "image/png", ".woff2": "font/woff2" }[path.extname(f)] || "application/octet-stream";
    res.writeHead(200, { "Content-Type": type }); fs.createReadStream(f).pipe(res);
  }).listen(0);
  const base = `http://127.0.0.1:${server.address().port}/`;
  const browser = await chromium.launch(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN, args: ["--no-sandbox"] } : {});
  const ctx = await browser.newContext({ viewport: { width: 412, height: 860 }, acceptDownloads: true, colorScheme: process.env.DARK ? "dark" : "light" });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const calls = { whisper: [], ask: [] };

  await page.addInitScript(() => {
    window.__mockTranscript = async (url) => ({
      video_id: "abcdefghijk", title: "Cara Menanam Cabai", language: "id", source: "manual", target: "id",
      segments: Array.from({ length: 40 }, (_, i) => ({ start: i * 6, duration: 6, text: i === 20 ? "gunakan pot berdiameter tiga puluh sentimeter" : `ini kalimat nomor ${i} tentang menanam cabai di rumah` })),
    });
  });
  await ctx.route(/fonts\.(googleapis|gstatic)\.com/, (r) => r.abort());
  await ctx.route(/raw\.githubusercontent\.com|cdn\.jsdelivr\.net/, (r) => {
    const name = (r.request().url().match(/v2\/([\w-]+)\.json/) || [])[1];
    return FILES[name] ? r.fulfill({ json: FILES[name] }) : r.fulfill({ status: 404, body: "{}" });
  });
  await ctx.route(/api\.coingecko\.com/, (r) => {
    const u = r.request().url();
    if (u.includes("coins/markets")) {
      const idr = u.includes("vs_currency=idr");
      return r.fulfill({ json: MARKETS.map((c) => ({ ...c, current_price: c.current_price * (idr ? 16000 : 1) })) });
    }
    return r.fulfill({ json: { bitcoin: { usd: 74007, idr: 1.18e9, usd_24h_change: 1 } } });
  });
  await ctx.route(LLM + "/**", async (r) => {
    const u = r.request().url();
    const body = JSON.parse(r.request().postData() || "{}");
    if (u.endsWith("/ask-video")) {
      calls.ask.push(body);
      return r.fulfill({ headers: { "Content-Type": "text/event-stream" },
        body: 'event: sources\ndata: [{"start":120,"label":"2:00"}]\n\ndata: {"response":"Pot yang disarankan berdiameter **30 cm** [2:00]."}\n\ndata: [DONE]\n\n' });
    }
    if (u.endsWith("/whisper")) {
      calls.whisper.push(body);
      const n = calls.whisper.length;
      return r.fulfill({ json: { text: "x", language: "id", segments: [{ start: 0, end: 4, text: `halo ini bagian ${n} dari rekaman` }, { start: 30, end: 35, text: "kita bahas cara membuat sambal" }] } });
    }
    return r.fulfill({ status: 404, json: { error: "Tidak ditemukan." } });
  });

  const shot = async (n) => shots && page.screenshot({ path: path.join(shots, n + ".png"), fullPage: false });
  const wait = (ms) => page.waitForTimeout(ms);

  // ---------------------------------------------------------------- menu baru di beranda
  await page.goto(base + "index.html");
  await page.waitForSelector(".menu-tile");
  for (const id of ["kripto", "cari", "simpan"]) assert.ok(await page.$(`.menu-tile[data-go="${id}"]`), "menu " + id);

  // ---------------------------------------------------------------- transkripsi YouTube → riwayat, tanya isi video, ekspor
  await page.goto(base + "index.html#/transcribe");
  await page.fill("#yt", "https://youtu.be/abcdefghijk");
  await page.click("#ytGo");
  await page.waitForSelector(".done-banner");
  assert.ok(await page.$("#qaForm"), "kartu tanya isi video tampil");
  await page.fill("#qaQ", "Berapa ukuran pot?");
  await page.press("#qaQ", "Enter");
  await page.waitForFunction(() => document.querySelector("#qaBox .bubble.ai b"));
  assert.match(await page.textContent("#qaBox"), /30 cm/);
  assert.ok(await page.$('#qaBox .ts-link[data-seek="120"]'), "stempel waktu jadi tautan");
  assert.equal(calls.ask[0].title, "Cara Menanam Cabai");
  assert.ok(calls.ask[0].paragraphs.length > 2 && calls.ask[0].paragraphs[0].start === 0);
  await shot("1-tanya-video");

  await page.click('[data-action="openExport"]');
  for (const [fmt, re] of [["txt", /\[0:00\] /], ["md", /## Transkrip lengkap/], ["srt", /^1\n00:00:00,000 --> 00:00:06,000\n/]]) {
    if (fmt !== "txt") await page.click('[data-action="openExport"]');
    const [dl] = await Promise.all([page.waitForEvent("download"), page.click(`[data-export="${fmt}"]`)]);
    assert.equal(dl.suggestedFilename(), `Cara-Menanam-Cabai.${fmt}`);
    const text = fs.readFileSync(await dl.path(), "utf8");
    assert.match(text, re, "isi berkas " + fmt);
  }

  // ---------------------------------------------------------------- Simpanan: riwayat tercatat & bisa dibuka offline
  await page.goto(base + "index.html#/simpan");
  await page.waitForSelector("[data-history]");
  assert.match(await page.textContent(".hist-row"), /Cara Menanam Cabai/);
  await shot("2-simpanan");
  await page.click("[data-history]");
  await page.waitForSelector(".done-banner");
  assert.match(await page.textContent(".done-banner"), /dari Riwayat/);

  // ---------------------------------------------------------------- Cari Berita + simpan berita
  await page.goto(base + "index.html#/cari");
  await page.waitForSelector("#cariQ");
  await page.fill("#cariQ", "harga beras");
  await wait(300);
  let rows = await page.$$eval(".result-row .result-main", (els) => els.map((e) => e.dataset.read));
  assert.deepEqual(rows.slice(0, 2), ["https://k/beras", "https://k/ihsg"], "judul yang cocok di urutan teratas");
  assert.ok(await page.$(".result-row mark"), "kata dicari ditandai");
  await page.click('.seg-opt:has(input[value="new"])');
  rows = await page.$$eval(".result-row .result-main", (els) => els.map((e) => e.dataset.read));
  assert.equal(rows[0], "https://k/ihsg", "urut terbaru");
  await page.click('[data-chip="ckind"][data-val="berita"]');
  rows = await page.$$eval(".result-row .result-main", (els) => els.map((e) => e.dataset.read));
  assert.deepEqual(rows, ["https://k/beras"]);
  await page.click('[data-save-news="https://k/beras"]');
  await shot("3-cari");
  await page.goto(base + "index.html#/simpan");
  await page.click('.seg-opt:has(input[value="berita"])');
  assert.match(await page.textContent(".section"), /Harga beras naik di Jakarta/);

  // simpan dari dialog artikel
  await page.goto(base + "index.html#/utama");
  await page.waitForSelector('[data-article="hot:0"]');
  await page.click('[data-article="hot:0"]');
  await page.click("#saveArtBtn");
  assert.match(await page.textContent("#saveArtBtn"), /Tersimpan/);
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("saved-news")));
  assert.deepEqual(saved.map((x) => x.l), ["https://k/dpr", "https://k/beras"]);

  // ---------------------------------------------------------------- Whisper (file dari HP, jalur browser)
  const wavPath = path.join(os.tmpdir(), "sl-tone.wav");
  fs.writeFileSync(wavPath, tone(70));
  await page.goto(base + "index.html#/transcribe");
  await page.click('.seg-opt:has(input[value="file"])');
  const [chooser] = await Promise.all([page.waitForEvent("filechooser"), page.click('[data-action="pickAudio"]')]);
  await chooser.setFiles(wavPath);
  await page.waitForSelector(".done-banner", { timeout: 20000 });
  assert.equal(calls.whisper.length, 2, "70 dtk → 2 potongan");
  assert.equal(calls.whisper[1].language, "id", "bahasa potongan pertama dipakai untuk potongan berikutnya");
  const wav = Buffer.from(calls.whisper[0].audio, "base64");
  assert.equal(wav.toString("ascii", 0, 4), "RIFF");
  assert.equal(wav.readUInt32LE(24), 16000, "16 kHz");
  assert.equal(wav.readUInt16LE(22), 1, "mono");
  assert.match(await page.textContent(".transcript"), /bagian 2 dari rekaman/);
  await page.click('.seg-opt:has(input[value="asli"])');
  const starts = await page.$$eval(".transcript .para", (els) => els.map((e) => +e.dataset.start));
  assert.ok(starts.some((s) => s >= 60), "stempel waktu potongan ke-2 digeser +60 dtk");
  assert.match(await page.textContent(".done-banner"), /Whisper/);
  await shot("4-whisper");

  // ---------------------------------------------------------------- Kripto Top 100
  await page.goto(base + "index.html#/kripto");
  await page.waitForSelector('.coin-row[data-coin="bitcoin"]');
  await page.waitForFunction(() => document.querySelectorAll(".coin-row[data-coin]").length === 100);
  assert.match(await page.textContent('.coin-row[data-coin="bitcoin"]'), /US\$74\.007/);
  assert.match(await page.textContent("#kriptoChip"), /LIVE/);
  await shot("5-kripto");
  await page.click('[data-chip="ksort"][data-val="up"]');
  assert.equal(await page.$eval(".coin-row[data-coin]", (e) => e.dataset.coin), "coin5", "naik terbesar di atas");
  await page.click('[data-chip="ksort"][data-val="down"]');
  assert.equal(await page.$eval(".coin-row[data-coin]", (e) => e.dataset.coin), "coin9");
  await page.fill("#kriptoQ", "btc");
  await wait(300);
  assert.equal((await page.$$(".coin-row[data-coin]")).length, 1);
  await page.click('.seg-opt:has(input[value="idr"])');
  await page.waitForFunction(() => /Rp1\.184\./.test(document.querySelector('.coin-row[data-coin="bitcoin"]').textContent));
  await page.click('.coin-row[data-coin="bitcoin"]');
  await page.waitForSelector(".sheet .chart");
  assert.match(await page.textContent(".sheet"), /Analisa arah BTC/);
  assert.match(await page.textContent(".sheet"), /Tertinggi sepanjang masa/);
  await wait(700); await shot("6-koin");

  // CoinGecko membatasi (429) → data cadangan Rheus Cloud
  const p2 = await ctx.newPage();
  await p2.route(/api\.coingecko\.com/, (r) => r.fulfill({ status: 429, body: "{}" }));
  await p2.goto(base + "index.html#/kripto");
  await p2.waitForFunction(() => /cadangan/.test(document.body.textContent) && /TERSIMPAN/.test(document.body.textContent));
  assert.match(await p2.textContent(".note"), /429/);

  assert.deepEqual(errors, [], "tidak ada galat JavaScript");
  await browser.close();
  server.close();
  console.log("SiLengkap app e2e: semua uji lulus ✓");
})().catch((e) => { console.error(e); process.exit(1); });
