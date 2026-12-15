const express = require("express");
const { spawn } = require("child_process");
const net = require("net");
const path = require("path");
const { domainToASCII } = require("url");

const app = express();
const PING_TIMEOUT_MS = 4000;
const MAX_PING_OUTPUT = 4096;
const MAX_CONCURRENT_CHECKS = 4;
let activeChecks = 0;

app.disable("x-powered-by");
app.use((req, res, next) => {
  res.set({
    "Content-Security-Policy": "default-src 'none'; style-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY"
  });
  next();
});
app.use(express.urlencoded({ extended: false, limit: "1kb", parameterLimit: 1 }));

const recent = [
  { host: "shop-printer.club", status: "up", detail: "1 packet, 12 ms" },
  { host: "booth-cam.club", status: "down", detail: "no reply" }
];

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function normalizeHost(value) {
  if (typeof value !== "string") return null;
  const input = value.trim();
  if (!input || input.length > 253) return null;

  if (net.isIP(input)) return input;

  const hostname = domainToASCII(input);
  if (!hostname || hostname.length > 253) return null;
  const labels = (hostname.endsWith(".") ? hostname.slice(0, -1) : hostname).split(".");
  if (/^[0-9.]+$/.test(hostname)) return null;
  if (
    labels.some(
      (label) =>
        label.length < 1 ||
        label.length > 63 ||
        !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(label)
    )
  ) {
    return null;
  }
  return hostname;
}

function pingHost(host, callback) {
  const args =
    process.platform === "win32"
      ? ["-n", "1", "-w", "2000", host]
      : ["-c", "1", "-W", "2", host];
  let child;
  try {
    child = spawn("ping", args, { shell: false, windowsHide: true });
  } catch (error) {
    console.error("Ping process failed:", error.code || "unknown error");
    callback({ status: "down", detail: "Ping is unavailable." });
    return;
  }
  let output = "";
  let timedOut = false;
  let outputLimitReached = false;
  let finished = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    child.kill();
  }, PING_TIMEOUT_MS);

  const collectOutput = (chunk) => {
    const text = chunk.toString("utf8");
    const remaining = MAX_PING_OUTPUT - output.length;
    output += text.slice(0, remaining);
    if (text.length > remaining) {
      outputLimitReached = true;
      child.kill();
    }
  };
  child.stdout.on("data", collectOutput);
  child.stderr.on("data", collectOutput);

  const finish = (code, error) => {
    if (finished) return;
    finished = true;
    clearTimeout(timeout);

    if (error) {
      console.error("Ping process failed:", error.code || "unknown error");
      callback({ status: "down", detail: "Ping is unavailable." });
      return;
    }

    callback({
      status: !timedOut && !outputLimitReached && code === 0 ? "up" : "down",
      detail:
        outputLimitReached
          ? "Ping output exceeded its limit."
          : output.trim().slice(0, 800) || (timedOut ? "Request timed out." : "No reply.")
    });
  };

  child.once("error", (error) => finish(null, error));
  child.once("close", (code) => finish(code, null));
}

function page(error, result) {
  const rows = recent
    .map(
      (row) => `<tr><td>${escapeHtml(row.host)}</td><td>${escapeHtml(row.status)}</td><td>${escapeHtml(row.detail)}</td></tr>`
    )
    .join("");
  const card = result
    ? `<article class="card"><p class="status">${escapeHtml(result.status)}</p><h2>${escapeHtml(result.host)}</h2><pre>${escapeHtml(result.detail)}</pre></article>`
    : "";
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Reach</title>
  <link rel="stylesheet" href="/styles.css">
</head>
<body>
  <div class="shell">
    <header class="top">
      <a class="brand" href="/"><span class="mark">Rh</span><span><strong>Reach</strong><em>Is the host up?</em></span></a>
    </header>
    <main>
      <section class="hero">
        <h1>One host. One reply.</h1>
        <p class="lede">Reach pings a club host and keeps the reply. No account.</p>
      </section>
      <form method="post" action="/" class="stack">
        <label><span>Host</span><input name="host" placeholder="shop-printer.club" required></label>
        <button type="submit">Check</button>
      </form>
      ${error ? `<p class="flash">${escapeHtml(error)}</p>` : ""}
      ${card}
      <h2 class="section">Recent checks</h2>
      <table>
        <thead><tr><th>Host</th><th>Status</th><th>Reply</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </main>
    <footer>Reach is unofficial. It only pings what you type.</footer>
  </div>
</body>
</html>`;
}

app.get("/health", (_req, res) => {
  res.json({ ok: true });
});

app.get("/styles.css", (req, res, next) => {
  res.sendFile(path.join(__dirname, "public", "styles.css"), (err) => {
    if (err) next(err);
  });
});

app.get("/", (_req, res) => {
  res.type("html").send(page(null, null));
});

app.post("/", (req, res) => {
  const rawHost = req.body && req.body.host;
  if (typeof rawHost !== "string" || !rawHost.trim()) {
    return res.status(400).type("html").send(page("Host is required.", null));
  }
  const host = normalizeHost(rawHost);
  if (!host) {
    return res.status(400).type("html").send(page("Enter a valid hostname or IP address.", null));
  }
  if (activeChecks >= MAX_CONCURRENT_CHECKS) {
    return res.status(503).type("html").send(page("Too many checks are in progress. Try again shortly.", null));
  }

  activeChecks += 1;
  pingHost(host, (result) => {
    activeChecks -= 1;
    if (!res.destroyed) {
      res.type("html").send(page(null, { host, ...result }));
    }
  });
});

app.use((_req, res) => {
  res.status(404).type("text").send("Not found.");
});

app.use((err, _req, res, next) => {
  if (res.headersSent) return next(err);
  const status = [400, 413, 415].includes(err.status) ? err.status : 500;
  if (status === 500) {
    console.error("Request processing failed:", err.message);
  }
  res
    .status(status)
    .type("text")
    .send(status === 413 ? "Request too large." : status === 500 ? "Internal server error." : "Invalid request.");
});

const port = Number(process.env.PORT || 3000);
const server = app.listen(port, "0.0.0.0", () => {
  console.log(`Reach listening on ${port}`);
});
server.requestTimeout = 10000;
server.headersTimeout = 10000;
server.keepAliveTimeout = 5000;
