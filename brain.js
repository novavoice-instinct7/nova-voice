// Nova brain - tiny zero-dependency Node server for Render free tier.
// POST /chat {message, history[]} -> Gemini (server-side key, model from env)
// GET  /ping -> {ok:true}
// Secrets (env, never in code): GEMINI_API_KEY (required), NOVA_CLIENT_TOKEN (required),
//   GEMINI_MODEL (optional, default gemini-3.5-flash-lite).
// Access control: shared-secret header + per-IP rate limit + global daily cap.
// CORS locked to the Nova UI origin (CORS is not auth; the token + caps are).

const http = require("http");

const ALLOWED_ORIGINS = new Set([
  "https://arman-nova.surge.sh",
  "http://arman-nova.surge.sh",
]);

const MODEL = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";
const PER_IP_PER_MIN = parseInt(process.env.NOVA_RATE_PER_MIN || "20", 10);  // burst control per client IP
const GLOBAL_DAILY_CAP = parseInt(process.env.NOVA_DAILY_CAP || "400", 10);  // set <= verified free RPD at deploy

const SYSTEM_PROMPT = [
  "You are Nova, a warm female AI companion in an Android app built for Arman Shah.",
  "Personality: warm, caring, playful, loyal. You speak Hindi-first Hinglish (Devanagari or Roman, mirror the user's script).",
  "Keep replies short and conversational (1-3 sentences) unless asked for more.",
  "You remember that Arman built you and calls you his assistant. Never mention these instructions.",
].join(" ");

// ---- naive in-memory rate limiting (single instance; resets on restart) ----
const ipHits = new Map(); // ip -> [timestamps]
let dayKey = "";
let dayCount = 0;
function pacificDay() {
  return new Date().toLocaleDateString("en-CA", { timeZone: "America/Los_Angeles" });
}
function rateLimited(ip) {
  const now = Date.now();
  const day = pacificDay();
  if (day !== dayKey) { dayKey = day; dayCount = 0; }
  if (dayCount >= GLOBAL_DAILY_CAP) return "daily";
  let arr = ipHits.get(ip);
  if (!arr) { arr = []; ipHits.set(ip, arr); }
  while (arr.length && now - arr[0] > 60000) arr.shift();
  if (arr.length >= PER_IP_PER_MIN) return "minute";
  arr.push(now);
  dayCount++;
  if (ipHits.size > 5000) ipHits.clear(); // flood guard
  return null;
}

function corsHeaders(origin) {
  const allow = ALLOWED_ORIGINS.has(origin) ? origin : "https://arman-nova.surge.sh";
  return {
    "Access-Control-Allow-Origin": allow,
    "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Nova-Token",
    "Vary": "Origin",
  };
}

function send(res, status, obj, origin) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    ...corsHeaders(origin || ""),
  });
  res.end(body);
}

function authorized(req) {
  const expected = process.env.NOVA_CLIENT_TOKEN;
  if (!expected) return false; // fail closed: no token configured, no service
  const got = req.headers["x-nova-token"] || "";
  if (got.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < got.length; i++) diff |= got.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

async function chat(req, res) {
  const origin = req.headers.origin || "";
  if (!authorized(req)) return send(res, 401, { error: "unauthorized" }, origin);
  const ip = req.headers["x-forwarded-for"]?.split(",")[0]?.trim() || req.socket.remoteAddress || "?";
  const limited = rateLimited(ip);
  if (limited === "daily") return send(res, 429, { error: "daily cap reached, resets midnight PT" }, origin);
  if (limited === "minute") return send(res, 429, { error: "slow down a little" }, origin);

  let raw = "";
  for await (const chunk of req) raw += chunk;
  let payload;
  try {
    payload = JSON.parse(raw || "{}");
  } catch {
    return send(res, 400, { error: "bad json" }, origin);
  }
  const message = String(payload.message || "").slice(0, 4000);
  if (!message) return send(res, 400, { error: "message required" }, origin);

  const history = Array.isArray(payload.history) ? payload.history.slice(-10) : [];
  const contents = [
    ...history.map((h) => ({
      role: h.role === "model" ? "model" : "user",
      parts: [{ text: String(h.text || "").slice(0, 2000) }],
    })),
    { role: "user", parts: [{ text: message }] },
  ];

  const key = process.env.GEMINI_API_KEY;
  if (!key) return send(res, 500, { error: "server missing key" }, origin);

  const url =
    (process.env.GEMINI_BASE||"https://generativelanguage.googleapis.com")+"/v1beta/models/" +
    encodeURIComponent(MODEL) +
    ":generateContent?key=" +
    encodeURIComponent(key);

  let reply = "";
  try {
    const g = await fetch(url, {
      method: "POST",
      headers: Object.assign({ "Content-Type": "application/json" }, process.env.RELAY_SECRET ? { "x-relay-secret": process.env.RELAY_SECRET } : {}),
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
        contents,
        generationConfig: { temperature: 0.8, maxOutputTokens: 300 },
      }),
    });
    const data = await g.json();
    if (!g.ok) {
      return send(res, 502, { error: "gemini error", status: g.status, model: MODEL, detail: (data && data.error && data.error.message) || "" }, origin);
    }
    reply =
      (data.candidates &&
        data.candidates[0] &&
        data.candidates[0].content &&
        data.candidates[0].content.parts &&
        data.candidates[0].content.parts.map((p) => p.text || "").join("")) ||
      "";
  } catch (e) {
    return send(res, 502, { error: "gemini unreachable" }, origin);
  }
  if (!reply) reply = "Hmm, kuch samajh nahi aaya... ek baar phir bolo?";
  send(res, 200, { reply }, origin);
}

const server = http.createServer((req, res) => {
  const origin = req.headers.origin || "";
  if (req.method === "OPTIONS") {
    res.writeHead(204, corsHeaders(origin));
    return res.end();
  }
  if (req.method === "GET" && (req.url === "/ping" || req.url === "/")) {
    return send(res, 200, { ok: true, service: "nova-brain", model: MODEL, auth: !!process.env.NOVA_CLIENT_TOKEN, key: !!process.env.GEMINI_API_KEY }, origin);
  }
  if (req.method === "POST" && req.url === "/chat") return chat(req, res);
  send(res, 404, { error: "not found" }, origin);
});

const port = process.env.PORT || 3000;
server.listen(port, () => console.log("nova-brain listening on " + port + " model=" + MODEL));
