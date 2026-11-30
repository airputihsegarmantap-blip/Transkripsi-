// Uji Rheus LLM (Cloudflare Worker) tanpa akun Cloudflare: Workers AI & internet ditiru.
//   node eval/worker_test.mjs
import assert from "node:assert/strict";
import worker, { rank, parseCaptions, systemPrompt, chooseTrack, videoChunks, pickChunks, normalizeWhisper, WHISPER, WHISPER_OLD } from "../cloud/rheus-llm/worker.js";

const now = Date.now() / 1000;
const KB = { docs: [
  { t: "Harga beras naik di Jakarta", x: "Harga beras medium naik 5 persen.", s: "Kompas", l: "https://k/1", ts: now - 3600, v: 1, c: "ekonomi" },
  { t: "Timnas menang 2-0 atas Vietnam", x: "Gol dicetak di babak kedua.", s: "Detik", l: "https://d/2", ts: now - 7200, v: 0, c: "olahraga" },
  { t: "Warung bakso viral di TikTok", x: "Kuah unik membuat antre panjang.", s: "Detik", l: "https://d/3", ts: now - 600, v: 0, c: "makanan" },
] };
let lastAI = null;
globalThis.fetch = async (u) => {
  u = String(u);
  if (u.includes("knowledge.json")) return new Response(JSON.stringify(KB));
  if (u.includes("wikipedia.org")) return new Response(JSON.stringify({ query: { pages: [{ index: 1, title: "Beras", extract: "Beras adalah bagian bulir padi yang telah dipisah dari sekam. ".repeat(3) }] } }));
  if (u.includes("coingecko")) return new Response(JSON.stringify({ bitcoin: { usd: 90000, idr: 1.4e9, usd_24h_change: 1.5 } }));
  if (u.includes("youtubei/v1/player")) return new Response(JSON.stringify({ videoDetails: { title: "Tes" }, captions: { playerCaptionsTracklistRenderer: { captionTracks: [{ baseUrl: "https://yt/timedtext?x=1", languageCode: "id", kind: "asr" }] } } }));
  if (u.includes("timedtext")) return new Response('<transcript><text start="0" dur="2">halo semua</text><text start="2" dur="2">apa kabar &amp;amp; selamat</text></transcript>');
  throw new Error("fetch tak terduga: " + u);
};
const env = {
  KNOWLEDGE_URL: "https://x/knowledge.json",
  AI: { run: async (model, opts) => {
    lastAI = { model, opts };
    if (model === WHISPER) {
      if (env.whisperFail) throw new Error("model turbo tidak tersedia");
      return { text: "halo semua apa kabar", transcription_info: { language: "id" }, segments: [{ start: 0, end: 2.5, text: " halo semua" }, { start: 2.5, end: 4, text: "apa kabar " }] };
    }
    if (model === WHISPER_OLD) return { text: "halo dunia", words: [{ word: "halo", start: 0, end: 0.5 }, { word: "dunia", start: 0.5, end: 1 }, { word: "lagi", start: 12, end: 12.4 }] };
    return new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('data: {"response":"Harga beras naik [1]."}\n\ndata: [DONE]\n\n')); c.close(); } });
  } },
};
const waits = [];
const ctx = { waitUntil: (p) => waits.push(p) };
const call = async (path, body) => {
  const res = await worker.fetch(new Request("https://w" + path, body ? { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json" } } : {}), env, ctx);
  const text = await res.text();
  await Promise.all(waits);
  return { res, text };
};

// pencarian konteks
assert.equal(rank(KB.docs, "berapa harga beras sekarang")[0].t, "Harga beras naik di Jakarta");
assert.equal(rank(KB.docs, "apa itu")[0], undefined);

// /health
let r = await call("/health");
assert.equal(JSON.parse(r.text).model, "@cf/meta/llama-3.2-3b-instruct");

// /chat: event sumber + token, konteks berita & wikipedia masuk ke system prompt
r = await call("/chat", { messages: [{ role: "user", content: "harga beras naik?" }] });
assert.match(r.res.headers.get("content-type"), /event-stream/);
assert.match(r.text, /^event: sources\ndata: \[/);
assert.match(r.text, /Harga beras naik \[1\]/);
const sys = lastAI.opts.messages[0].content;
assert.match(sys, /\[1\] Harga beras naik di Jakarta — Kompas \(terverifikasi\)/);
assert.match(sys, /Wikipedia/);
assert.match(sys, /\(belum terverifikasi\)/);          // sumber tanpa konfirmasi ditandai
assert.match(sys, /Jangan pernah menyatakannya sebagai fakta/);
assert.equal(lastAI.opts.stream, true);

// pertanyaan bitcoin → harga live masuk konteks
await call("/chat", { messages: [{ role: "user", content: "harga bitcoin hari ini" }] });
assert.match(lastAI.opts.messages[0].content, /BTC = US\$90,000/);

// /chat kosong → 400
r = await call("/chat", { messages: [] });
assert.equal(r.res.status, 400);

// /summarize
r = await call("/summarize", { title: "Video", text: "kata ".repeat(100) });
assert.match(lastAI.opts.messages[0].content, /Ringkas transkrip video/);

// /transcript cadangan
r = await call("/transcript?v=abcdefghijk");
const t = JSON.parse(r.text);
assert.equal(t.segments.length, 2);
assert.equal(t.segments[1].text, "apa kabar & selamat");
assert.equal(t.via, "rheus-cloud");
assert.equal(parseCaptions('<p t="1500" d="500">hai</p>')[0].start, 1.5);
assert.ok(systemPrompt([]).includes("Tidak ada konteks"));

// pilihan bahasa transkripsi
const tk = [
  { baseUrl: "https://yt/en-asr&fmt=srv3", languageCode: "en", kind: "asr", isTranslatable: true },
  { baseUrl: "https://yt/id-manual", languageCode: "id", isTranslatable: true },
  { baseUrl: "https://yt/en-manual", languageCode: "en", isTranslatable: true },
];
assert.deepEqual(chooseTrack(tk, "id"), { url: "https://yt/id-manual", language: "id", source: "manual" });
assert.deepEqual(chooseTrack(tk, "orig"), { url: "https://yt/en-manual", language: "en", source: "manual" });  // video berbahasa Inggris: subtitle manual Inggris
const en = [{ baseUrl: "https://yt/en-asr", languageCode: "en", kind: "asr", isTranslatable: true }];
assert.deepEqual(chooseTrack(en, "id"), { url: "https://yt/en-asr&tlang=id", language: "id", source: "terjemahan" });
assert.deepEqual(chooseTrack(en, "orig"), { url: "https://yt/en-asr", language: "en", source: "otomatis" });
assert.equal(chooseTrack(en, "en").source, "otomatis");
assert.equal(chooseTrack(en, "ja").url, "https://yt/en-asr&tlang=ja");
r = await call("/transcript?v=abcdefghijk&lang=orig");
assert.equal(JSON.parse(r.text).target, "orig");
r = await call("/transcript?v=abcdefghijk&lang=%3Cscript%3E");
assert.equal(JSON.parse(r.text).target, "id");   // masukan aneh → default

// /ask-video: tanya jawab isi video
const paras = Array.from({ length: 40 }, (_, i) => ({ start: i * 30, text: (i === 25 ? "resep rendang memakai santan kental dan bumbu rempah " : "obrolan pembuka tentang hal lain ") .repeat(12) }));
const ch = videoChunks(paras);
assert.ok(ch.length > 10 && ch[0].start === 0);
const pk = pickChunks(ch, "bagaimana resep rendang santan", 3000);
assert.ok(pk.some((c) => c.x.includes("rendang")), "bagian yang relevan terpilih");
assert.equal(pk[0].start, 0);                                   // pembuka selalu ikut
assert.ok(pk.every((c, i) => i === 0 || c.start > pk[i - 1].start)); // urut waktu
assert.equal(pickChunks(ch.slice(0, 2), "apa saja").length, 2); // video pendek: semua bagian
r = await call("/ask-video", { title: "Masak", paragraphs: paras, messages: [{ role: "user", content: "bagaimana resep rendang santan?" }] });
assert.match(r.text, /^event: sources\ndata: \[\{"start":/);
const vsys = lastAI.opts.messages[0].content;
assert.match(vsys, /HANYA berdasarkan TRANSKRIP/);
assert.match(vsys, /\[12:00\][^\n]*resep rendang/);
assert.match(vsys, /\[1[35]:00\]/);   // tetangga bagian relevan ikut
assert.ok(vsys.length < 16000);
r = await call("/ask-video", { title: "x", paragraphs: [], messages: [{ role: "user", content: "apa?" }] });
assert.equal(r.res.status, 400);

// /whisper: model turbo, lalu cadangan whisper lama
const wav = Buffer.alloc(2000, 1).toString("base64");
r = await call("/whisper", { audio: wav, language: "id" });
let w = JSON.parse(r.text);
assert.equal(w.language, "id");
assert.deepEqual(w.segments[0], { start: 0, end: 2.5, text: "halo semua" });
assert.equal(lastAI.opts.language, "id");
assert.equal(typeof lastAI.opts.audio, "string");
env.whisperFail = true;
r = await call("/whisper", { audio: wav });
w = JSON.parse(r.text);
assert.equal(w.model, WHISPER_OLD);
assert.ok(Array.isArray(lastAI.opts.audio) && lastAI.opts.audio.length === 2000);
assert.equal(w.segments.length, 2);                              // kata dikelompokkan per ±8 dtk
env.whisperFail = false;
r = await call("/whisper", { audio: "" });
assert.equal(r.res.status, 400);
assert.deepEqual(normalizeWhisper({ text: "hai" }).segments, [{ start: 0, end: 0, text: "hai" }]);

console.log("Rheus LLM worker: semua uji lulus ✓");
