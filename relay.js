// Tiny pass-through to the Gemini API, run in a Gemini-supported region.
const http = require("http");
const BASE = "https://generativelanguage.googleapis.com";
http.createServer(async (req, res) => {
  if (req.url === "/ping") { res.writeHead(200); return res.end("ok"); }
  const secret = process.env.RELAY_SECRET;
  if (!secret || req.headers["x-relay-secret"] !== secret || !req.url.startsWith("/v1beta/")) {
    res.writeHead(401); return res.end("no");
  }
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", async () => {
    try {
      const g = await fetch(BASE + req.url, { method: req.method, headers: { "Content-Type": "application/json" }, body: req.method === "POST" ? Buffer.concat(chunks) : undefined });
      const buf = Buffer.from(await g.arrayBuffer());
      res.writeHead(g.status, { "Content-Type": g.headers.get("content-type") || "application/json" });
      res.end(buf);
    } catch (e) { res.writeHead(502); res.end("relay error"); }
  });
}).listen(process.env.PORT || 8080);
