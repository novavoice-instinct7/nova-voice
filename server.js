// nova-voice: tiny zero-dependency Gemini TTS proxy for Render free tier.
// POST /tts {text} -> audio/wav (24 kHz mono). GET /ping -> status.
// Secrets from env only: GEMINI_API_KEY, NOVA_TTS_TOKEN. Optional: TTS_MODEL, TTS_VOICE,
// TTS_DAILY_CAP, TTS_RATE_PER_MIN.
const http = require("http");

const ALLOWED_ORIGINS = new Set(["https://arman-nova.surge.sh", "http://arman-nova.surge.sh"]);
const MODEL = process.env.TTS_MODEL || "gemini-3.8-flash-tts";
const VOICE = process.env.TTS_VOICE || "Aoede";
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
  if (!key) return json(res, 500, { error: "server missing key" }, origin);
  // Each Gemini model has its own free-tier daily quota, so fall through to the next one on 429/5xx.
  const MODELS = [MODEL, "gemini-3.1-flash-tts-preview", "gemini-3.8-flash-lite-tts", "gemini-2.5-flash-preview-tts"]
    .filter((m, i, a) => a.indexOf(m) === i);
  try {
    let g, d, ok = false;
    for (const m of MODELS) {
      const url = (process.env.GEMINI_BASE||"https://generativelanguage.googleapis.com")+"/v1beta/models/" + encodeURIComponent(m) +
        ":generateContent?key=" + encodeURIComponent(key);
      g = await fetch(url, {
        method: "POST", headers: Object.assign({ "Content-Type": "application/json" }, process.env.RELAY_SECRET ? { "x-relay-secret": process.env.RELAY_SECRET } : {}),
        body: JSON.stringify({
          contents: [{ parts: [{ text }] }],
          generationConfig: {
            responseModalities: ["AUDIO"],
            speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: VOICE } } },
          },
        }),
      });
      d = await g.json();
      if (g.ok && d?.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data) { ok = true; break; }
      if (g.status !== 429 && g.status < 500) break;
    }
    if (!ok && !g.ok) return json(res, 502, { error: "gemini error", status: g.status }, origin);
    const b64 = d?.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
    if (!b64) return json(res, 502, { error: "no audio" }, origin);
    let pcm = Buffer.from(b64, "base64");
    pcm = trimTail(pcm);
    const body = wav(pcm);
    res.writeHead(200, { "Content-Type": "audio/wav", "Content-Length": body.length, ...cors(origin) });
    res.end(body);
  } catch (e) {
    json(res, 502, { error: "gemini unreachable" }, origin);
  }
}
http.createServer((req, res) => {
  const origin = req.headers.origin || "";
  if (req.method === "OPTIONS") { res.writeHead(204, cors(origin)); return res.end(); }
  if (req.method === "GET" && (req.url === "/ping" || req.url === "/"))
    return json(res, 200, { ok: true, service: "nova-voice", model: MODEL, voice: VOICE, key: !!process.env.GEMINI_API_KEY, auth: !!process.env.NOVA_TTS_TOKEN }, origin);
  if (req.method === "POST" && req.url === "/tts") return tts(req, res);
  json(res, 404, { error: "not found" }, origin);
}).listen(process.env.PORT || 3000, () => console.log("nova-voice up model=" + MODEL + " voice=" + VOICE));
