// nova-voice: tiny zero-dependency Gemini TTS proxy for Render free tier.
// POST /tts {text} -> audio/wav (24 kHz mono). GET /ping -> status.
// Secrets from env only: GEMINI_API_KEY, NOVA_TTS_TOKEN. Optional: TTS_MODEL, TTS_VOICE,
// TTS_DAILY_CAP, TTS_RATE_PER_MIN.
const http = require("http");

const ALLOWED_ORIGINS = new Set(["https://arman-nova.surge.sh", "http://arman-nova.surge.sh"]);
const MODEL = process.env.TTS_MODEL || "gemini-3.8-flash-tts";
const VOICE = process.env.TTS_VOICE || "Aoede";
const VOICE_MALE = process.env.TTS_VOICE_MALE || "Charon";
const GEMINI_VOICES = new Set(["Aoede","Kore","Leda","Zephyr","Puck","Charon","Orus","Fenrir","Enceladus","Iapetus","Algieba","Algenib","Achernar","Achird","Despina","Erinome","Gacrux","Laomedeia","Pulcherrima","Rasalgethi","Sadachbia","Sadaltager","Schedar","Sulafat","Umbriel","Vindemiatrix","Zubenelgenubi"]);
const PER_IP_PER_MIN = parseInt(process.env.TTS_RATE_PER_MIN || "8", 10);
const DAILY_CAP = parseInt(process.env.TTS_DAILY_CAP || "150", 10);
const MAX_CHARS = 400;

const ipHits = new Map();
let dayKey = "", dayCount = 0;
function pacificDay() { return new Date().toLocaleDateString("en-CA", { timeZone: "America/Los_Angeles" }); }
function limited(ip) {
  const now = Date.now(), day = pacificDay();
  if (day !== dayKey) { dayKey = day; dayCount = 0; }
  if (dayCount >= DAILY_CAP) return "daily";
  let arr = ipHits.get(ip); if (!arr) { arr = []; ipHits.set(ip, arr); }
  while (arr.length && now - arr[0] > 60000) arr.shift();
  if (arr.length >= PER_IP_PER_MIN) return "minute";
  arr.push(now); dayCount++;
  if (ipHits.size > 5000) ipHits.clear();
  return null;
}
function cors(origin) {
  return {
    "Access-Control-Allow-Origin": ALLOWED_ORIGINS.has(origin) ? origin : "https://arman-nova.surge.sh",
    "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Nova-Token",
    "Access-Control-Expose-Headers": "X-Voice, X-Voice-Note",
    "Vary": "Origin",
  };
}
function json(res, status, obj, origin) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", ...cors(origin || "") });
  res.end(JSON.stringify(obj));
}
function authorized(req) {
  const expected = process.env.NOVA_TTS_TOKEN;
  if (!expected) return false;
  const got = req.headers["x-nova-token"] || "";
  if (got.length !== expected.length) return false;
  let d = 0;
  for (let i = 0; i < got.length; i++) d |= got.charCodeAt(i) ^ expected.charCodeAt(i);
  return d === 0;
}
function wav(pcm) {
  const h = Buffer.alloc(44);
  h.write("RIFF", 0); h.writeUInt32LE(36 + pcm.length, 4); h.write("WAVE", 8); h.write("fmt ", 12);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(24000, 24); h.writeUInt32LE(48000, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write("data", 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}
// Gemini TTS appends a ~180 ms loud glitch burst after a short quiet gap. Drop the last 200 ms
// only when that burst is really there (loud tail), so real speech is never clipped.
function trimTail(pcm) {
  const rate = 24000, cut = Math.floor(rate * 0.2) * 2;
  if (pcm.length < rate * 2 * 0.8) return pcm;
  let s = 0, n = 0;
  for (let i = pcm.length - cut; i + 1 < pcm.length; i += 2) { const v = pcm.readInt16LE(i); s += v * v; n++; }
  const rms = Math.sqrt(s / (n || 1));
  return rms > 4000 ? pcm.subarray(0, pcm.length - cut) : pcm;
}

// ---- fast fallback voice: Microsoft neural voices (free, ~1 s) ----
let edgeLib = null;
try { edgeLib = require("msedge-tts"); } catch (e) { console.log("msedge-tts missing"); }
function pickEdgeVoice(text, male) {
  if (male) {
    if (/[\u0900-\u097F]/.test(text)) return /(\u0906\u0939\u0947|\u0906\u0939\u0947\u0924|\u0924\u0941\u092e\u094d\u0939\u0940|\u092e\u0932\u093e|\u0924\u0941\u0932\u093e|\u0915\u093e\u092f|\u0906\u0923\u093f|\u091d\u093e\u0932\u0947|\u0915\u0930\u093e\u092f\u091a\u0947|\u0938\u093e\u0902\u0917\u093e)/.test(text) && !/(\u0939\u0948|\u0939\u0948\u0902|\u0915\u094d\u092f\u093e)/.test(text) ? "mr-IN-ManoharNeural" : "hi-IN-MadhurNeural";
    return /\b(hai|hain|aap|boss|main|mein|kya|nahi|tum|ka|ki|ko|ho|hoon|aaj)\b/i.test(text) ? "hi-IN-MadhurNeural" : "en-IN-PrabhatNeural";
  }
  if (/[\u0900-\u097F]/.test(text)) {
    return /(\u0906\u0939\u0947|\u0906\u0939\u0947\u0924|\u0924\u0941\u092e\u094d\u0939\u0940|\u092e\u0932\u093e|\u0924\u0941\u0932\u093e|\u0915\u093e\u092f|\u0906\u0923\u093f|\u091d\u093e\u0932\u0947|\u0915\u0930\u093e\u092f\u091a\u0947|\u0938\u093e\u0902\u0917\u093e)/.test(text) && !/(\u0939\u0948|\u0939\u0948\u0902|\u0915\u094d\u092f\u093e)/.test(text) ? "mr-IN-AarohiNeural" : "hi-IN-SwaraNeural";
  }
  return /\b(hai|hain|aap|boss|main|mein|kya|nahi|tum|ka|ki|ko|ho|hoon|aaj)\b/i.test(text) ? "hi-IN-SwaraNeural" : "en-IN-NeerjaNeural";
}
async function edgeSpeak(text, male) {
  let last;
  for (let i = 0; i < 3; i++) { try { return await edgeOnce(text, male); } catch (e) { last = e; await new Promise((r) => setTimeout(r, 300)); } }
  throw last;
}
async function edgeOnce(text, male) {
  if (!edgeLib) throw new Error("no edge");
  const t = new edgeLib.MsEdgeTTS();
  await t.setMetadata(pickEdgeVoice(text, male), edgeLib.OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
  const r = t.toStream(text);
  const a = r.audioStream || r;
  const chunks = [];
  await new Promise((ok, bad) => {
    const to = setTimeout(() => bad(new Error("edge timeout")), 12000);
    a.on("data", (d) => chunks.push(d));
    a.on("end", () => { clearTimeout(to); ok(); });
    a.on("error", (e) => { clearTimeout(to); bad(e); });
  });
  const buf = Buffer.concat(chunks);
  if (buf.length < 800) throw new Error("edge empty");
  return buf;
}
async function geminiPcm(text, key, voiceName) {
  const MODELS = [MODEL, "gemini-3.1-flash-tts-preview", "gemini-3.8-flash-lite-tts", "gemini-2.5-flash-preview-tts"].filter((m, i, a) => a.indexOf(m) === i);
  const deadline = Date.now() + (parseInt(process.env.GEMINI_TTS_BUDGET_MS || "6000", 10));
  for (const m of MODELS) {
    const left = deadline - Date.now();
    if (left < 1500) break;
    const url = (process.env.GEMINI_BASE || "https://generativelanguage.googleapis.com") + "/v1beta/models/" + encodeURIComponent(m) + ":generateContent?key=" + encodeURIComponent(key);
    try {
      const g = await fetch(url, {
        method: "POST", signal: AbortSignal.timeout(left),
        headers: Object.assign({ "Content-Type": "application/json" }, process.env.RELAY_SECRET ? { "x-relay-secret": process.env.RELAY_SECRET } : {}),
        body: JSON.stringify({ contents: [{ parts: [{ text }] }], generationConfig: { responseModalities: ["AUDIO"], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voiceName || VOICE } } } } }),
      });
      const d = await g.json();
      const b64 = d?.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
      if (g.ok && b64) return trimTail(Buffer.from(b64, "base64"));
      if (g.status !== 429 && g.status < 500) break;
    } catch (e) { break; }
  }
  return null;
}
let geminiOff = 0, elevenOff = 0, elevenDay = "", elevenUsed = 0;
async function elevenSpeak(text, male) {
  const k = process.env.ELEVENLABS_API_KEY;
  if (!k || Date.now() < elevenOff) return null;
  const day = new Date().toISOString().slice(0, 10);
  if (day !== elevenDay) { elevenDay = day; elevenUsed = 0; }
  const t = text;
  if (t.length > 250) return null;
  if (elevenUsed + t.length > parseInt(process.env.ELEVEN_DAILY_CHARS || "700", 10)) return null;
  try {
    const r = await fetch("https://api.elevenlabs.io/v1/text-to-speech/" + (male ? (process.env.ELEVEN_VOICE_MALE || "pNInz6obpgDQGcFmaJgB") : (process.env.ELEVEN_VOICE || "EXAVITQu4vr4xnSDxMaL")) + "?output_format=mp3_44100_64", {
      method: "POST", signal: AbortSignal.timeout(parseInt(process.env.ELEVEN_TIMEOUT_MS || "3000", 10)),
      headers: { "xi-api-key": k, "Content-Type": "application/json" },
      body: JSON.stringify({ text: t, model_id: process.env.ELEVEN_MODEL || "eleven_flash_v2_5" }),
    });
    if (!r.ok) { if ([401, 402, 403, 429].includes(r.status)) elevenOff = Date.now() + 10 * 60 * 1000; return null; }
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length < 800) return null;
    elevenUsed += t.length;
    return buf;
  } catch (e) { return null; }
}
async function tts(req, res) {
  const origin = req.headers.origin || "";
  if (!authorized(req)) return json(res, 401, { error: "unauthorized" }, origin);
  const ip = req.headers["x-forwarded-for"]?.split(",")[0]?.trim() || req.socket.remoteAddress || "?";
  const l = limited(ip);
  if (l === "daily") return json(res, 429, { error: "daily cap reached" }, origin);
  if (l === "minute") return json(res, 429, { error: "slow down" }, origin);
  let raw = "";
  for await (const c of req) { raw += c; if (raw.length > 8000) break; }
  let p; try { p = JSON.parse(raw || "{}"); } catch { return json(res, 400, { error: "bad json" }, origin); }
  const text = String(p.text || "").replace(/\s+/g, " ").trim().slice(0, MAX_CHARS);
  if (!text) return json(res, 400, { error: "text required" }, origin);
  const key = process.env.GEMINI_API_KEY;
  const newClient = typeof p.lily === "boolean";
  const reqVoice = typeof p.voice === "string" ? p.voice.trim() : "";
  const male = reqVoice === "male" || (reqVoice !== "" && GEMINI_VOICES.has(reqVoice));
  const voiceName = reqVoice === "male" ? VOICE_MALE : (GEMINI_VOICES.has(reqVoice) ? reqVoice : VOICE);
  const vf = process.env.VOICE_FIRST;
  const send = (buf, type, voice, note) => {
    const h = { "Content-Type": type, "Content-Length": buf.length, "X-Voice": voice, ...cors(origin) };
    if (note) h["X-Voice-Note"] = note;
    res.writeHead(200, h);
    res.end(buf);
  };
  try {
    /* old app (no lily flag): keep the env-chosen order. New app: Gemini first (with a breaker), then Lily only if the user turned her on, else the fast voice. */
    const tryGemini = key && (newClient ? Date.now() >= geminiOff : (vf !== "edge" && vf !== "eleven"));
    const t0 = Date.now();
    if (tryGemini) {
      const pcm = await geminiPcm(text, key, voiceName);
      if (pcm) {
        if (newClient && Date.now() - t0 > parseInt(process.env.GEMINI_SLOW_MS || "9000", 10)) geminiOff = Date.now() + parseInt(process.env.GEMINI_OFF_MS || "1200000", 10);
        return send(wav(pcm), "audio/wav", "gemini");
      }
      if (newClient) geminiOff = Date.now() + parseInt(process.env.GEMINI_OFF_MS || "1200000", 10);
    }
    const wantEleven = newClient ? p.lily === true : vf !== "edge";
    let note = "";
    if (wantEleven) {
      const el = await elevenSpeak(text, male);
      if (el) return send(el, "audio/mpeg", "eleven");
      note = "lily-unavailable";
    }
    const mp3 = await edgeSpeak(text, male);
    return send(mp3, "audio/mpeg", "fast", note);
  } catch (e) {
    json(res, 502, { error: "voice unavailable" }, origin);
  }
}
http.createServer((req, res) => {
  const origin = req.headers.origin || "";
  if (req.method === "OPTIONS") { res.writeHead(204, cors(origin)); return res.end(); }
  if (req.method === "GET" && (req.url === "/ping" || req.url === "/"))
    return json(res, 200, { ok: true, service: "nova-voice", model: MODEL, voice: VOICE, voiceMale: VOICE_MALE, key: !!process.env.GEMINI_API_KEY, auth: !!process.env.NOVA_TTS_TOKEN }, origin);
  if (req.method === "POST" && req.url === "/tts") return tts(req, res);
  json(res, 404, { error: "not found" }, origin);
}).listen(process.env.PORT || 3000, () => console.log("nova-voice up model=" + MODEL + " voice=" + VOICE));
