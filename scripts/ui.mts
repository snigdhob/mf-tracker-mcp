#!/usr/bin/env node
/**
 * Optional local drag-and-drop CAS PDF uploader for mf-tracker-mcp.
 *
 * Kept separate from server.mts so the MCP server contains zero HTTP server,
 * file-upload, or subprocess code.
 *
 * Security & privacy properties:
 *   - Strictly bound to 127.0.0.1 (localhost only)
 *   - Validates Host header (defends against DNS rebinding)
 *   - Validates Origin header and per-run random CSRF token on all POST routes
 *   - Writes uploaded PDF to a 0o600 temp file and deletes it immediately
 *     after parsing (and on SIGINT/SIGTERM/exit)
 *   - Delegates parsing to scripts/import_cas.py via stdin (never CLI args)
 *   - Optional auto-shutdown after saving so no port stays open
 *
 * Usage:
 *   npm run ui
 *   node scripts/ui.mts
 */

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  HOLDINGS_FILE,
  getAmfiIndex,
  resolveSchemeIdentifier,
  round,
  writeHoldings,
  type HoldingRow,
} from "../server.mts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const IMPORT_CAS_SCRIPT = path.join(__dirname, "import_cas.py");
const LOCAL_HOST = "127.0.0.1";
const DEFAULT_PORT = 4321;
const REQUEST_TIMEOUT_MS = 60_000;
const SHUTDOWN_DELAY_MS = 150;
const FORCE_EXIT_TIMEOUT_MS = 1000;
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024; // 25 MB
const MAX_SAVE_BYTES = 2 * 1024 * 1024; // 2 MB
const PRIVATE_FILE_MODE = 0o600;
const TEMP_PDF_PREFIX = "mf_cas_";
const PDF_MAGIC_BYTES = "%PDF-";
const BACKUP_SUFFIX = ".bak";
const DEFAULT_ID_COLUMN = "scheme";
const NO_OPEN_FLAG = "--no-open";
const CSRF_HEADER = "x-mf-token";
const CONTENT_TYPE_JSON = "application/json; charset=utf-8";
const CONTENT_TYPE_HTML = "text/html; charset=utf-8";
const AMFI_ETF_CATEGORY_RE = /\betfs?\b|exchange traded fund/i;
const ROUTES = {
  ROOT: "/",
  INDEX: "/index.html",
  PREVIEW: "/api/preview",
  SAVE: "/api/save",
  SHUTDOWN: "/api/shutdown",
} as const;
const SECURITY_HEADERS: Record<string, string> = {
  "Content-Security-Policy":
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
};
const BROWSER_OPENERS: Record<string, string[]> = {
  darwin: ["open"],
  win32: ["rundll32", "url.dll,FileProtocolHandler"],
  default: ["xdg-open"],
};
const SESSION_TOKEN = crypto.randomBytes(24).toString("hex");
const activeTempFiles = new Set<string>();

function cleanupTempFile(filePath) {
  if (!filePath) return;
  activeTempFiles.delete(filePath);
  try {
    fs.unlinkSync(filePath);
  } catch {
    // ignore if already removed
  }
}

function cleanupAllTempFiles() {
  for (const filePath of [...activeTempFiles]) {
    cleanupTempFile(filePath);
  }
}

process.on("exit", cleanupAllTempFiles);
process.on("SIGINT", () => {
  cleanupAllTempFiles();
  process.exit(0);
});
process.on("SIGTERM", () => {
  cleanupAllTempFiles();
  process.exit(0);
});

function resolvePythonBin() {
  if (process.env.PYTHON_BIN) return process.env.PYTHON_BIN;
  const repoRoot = path.resolve(__dirname, "..");
  const venvPython =
    process.platform === "win32"
      ? path.join(repoRoot, ".venv", "Scripts", "python.exe")
      : path.join(repoRoot, ".venv", "bin", "python3");
  return fs.existsSync(venvPython) ? venvPython : "python3";
}

function runCasImporter(pdfPath, password, dryRun = true) {
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(IMPORT_CAS_SCRIPT)) {
      reject(new Error(`CAS importer script not found at ${IMPORT_CAS_SCRIPT}`));
      return;
    }
    const args = [
      IMPORT_CAS_SCRIPT,
      pdfPath,
      "--json",
      "--password-stdin",
      "--output",
      HOLDINGS_FILE,
    ];
    if (dryRun) args.push("--dry-run");

    const pythonBin = resolvePythonBin();
    const child = spawn(pythonBin, args, {
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString()));
    child.stderr.on("data", (d) => (stderr += d.toString()));
    child.on("error", (err) => reject(new Error(`Failed to run python3: ${err.message}`)));
    child.on("close", (code) => {
      try {
        const parsed = JSON.parse(stdout);
        if (!parsed.ok) reject(new Error(parsed.error || `CAS import failed (exit ${code})`));
        else resolve(parsed);
      } catch {
        reject(new Error(stderr.trim() || stdout.trim() || `CAS import failed (exit ${code})`));
      }
    });

    child.stdin.on("error", () => {
      // Ignore EPIPE when import_cas.py exits early before reading stdin.
    });
    child.stdin.write(String(password ?? ""));
    child.stdin.end();
  });
}

function buildUiHtml(token) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>MF Tracker — Local CAS Importer</title>
<style>
  :root { color-scheme: light dark; font-family: system-ui, -apple-system, sans-serif; }
  body { max-width: 820px; margin: 40px auto; padding: 0 20px; line-height: 1.5; }
  h1 { margin-bottom: 4px; font-size: 1.6rem; }
  .sub { opacity: 0.78; margin-top: 0; font-size: 0.92rem; }
  .trust { font-size: 0.84rem; opacity: 0.8; margin-top: 6px; padding: 8px 12px; border-radius: 8px; border: 1px solid rgba(128,128,128,0.28); }
  .card { border: 1px solid rgba(128,128,128,0.3); border-radius: 12px; padding: 20px; margin: 18px 0; }
  .drop { border: 2px dashed rgba(128,128,128,0.45); border-radius: 10px; padding: 28px; text-align: center; cursor: pointer; }
  .drop.active { border-color: #2563eb; background: rgba(37,99,235,0.08); }
  label { display: block; margin-top: 14px; font-weight: 600; font-size: 0.9rem; }
  label.inline { display: flex; align-items: center; gap: 8px; margin-top: 12px; font-weight: 400; font-size: 0.88rem; cursor: pointer; }
  input[type="password"] { width: 100%; box-sizing: border-box; padding: 10px 12px; border-radius: 8px; border: 1px solid rgba(128,128,128,0.4); margin-top: 6px; font-size: 0.95rem; }
  .row { display: flex; gap: 10px; margin-top: 16px; flex-wrap: wrap; align-items: center; }
  button { padding: 10px 18px; border-radius: 8px; border: 0; cursor: pointer; font-weight: 600; font-size: 0.92rem; }
  button.primary { background: #2563eb; color: #fff; }
  button.save { background: #16a34a; color: #fff; }
  button.ghost { background: transparent; border: 1px solid rgba(128,128,128,0.4); color: inherit; }
  button:disabled { opacity: 0.5; cursor: not-allowed; }
  table { width: 100%; border-collapse: collapse; margin-top: 12px; font-size: 0.88rem; }
  th, td { text-align: left; padding: 8px 6px; border-bottom: 1px solid rgba(128,128,128,0.2); }
  th.num, td.num { text-align: right; font-variant-numeric: tabular-nums; }
  .badge { font-size: 0.72rem; padding: 2px 6px; border-radius: 99px; border: 1px solid rgba(128,128,128,0.35); margin-left: 6px; }
  .msg { padding: 10px 12px; border-radius: 8px; margin-top: 12px; font-size: 0.9rem; }
  .err { background: rgba(220,38,38,0.12); color: #dc2626; }
  .ok { background: rgba(22,163,74,0.12); color: #16a34a; }
  .warn { background: rgba(217,119,6,0.12); color: #b45309; }
</style>
</head>
<body>
  <h1>MF Tracker — Local CAS Importer</h1>
  <p class="sub">Runs strictly on <code>127.0.0.1</code>. Your PDF, password, PAN, and folio numbers never leave your computer and are never stored.</p>
  <p class="trust">
    <strong>Offline check:</strong> Parsing works with Wi-Fi turned off.
    Prefer zero browser and zero <code>/tmp</code> copy? Close this page and run
    <code>npm run import-cas -- ~/Downloads/cas.pdf --dry-run</code> in your terminal.
  </p>

  <div class="card">
    <div id="drop" class="drop">
      <div id="fileLabel">Drop your MFCentral / CAMS / KFintech CAS PDF here, or click to browse</div>
      <input id="fileInput" type="file" accept=".pdf,application/pdf" hidden />
    </div>

    <label for="pw">CAS PDF Password (usually PAN + DOB or your chosen password)</label>
    <input id="pw" type="password" autocomplete="off" placeholder="Never saved or logged" />

    <div class="row">
      <button id="previewBtn" class="primary">Preview Holdings</button>
      <button id="saveBtn" class="save" disabled>Save to holdings.csv</button>
      <button id="stopBtn" class="ghost">Stop Server</button>
    </div>

    <label class="inline">
      <input id="autoClose" type="checkbox" checked />
      Shut down this local server automatically after saving
    </label>

    <div id="status"></div>
  </div>

  <div id="results" class="card" style="display:none">
    <strong id="resultsTitle"></strong>
    <table>
      <thead>
        <tr>
          <th>Code / ISIN</th>
          <th>Fund</th>
          <th class="num">Units</th>
          <th class="num">Invested (₹)</th>
          <th class="num">CAS Value (₹)</th>
        </tr>
      </thead>
      <tbody id="tbody"></tbody>
    </table>
    <div id="warnings"></div>
  </div>

<script>
const CSRF_TOKEN = ${JSON.stringify(token)};
const drop = document.getElementById("drop");
const fileInput = document.getElementById("fileInput");
const fileLabel = document.getElementById("fileLabel");
const pwInput = document.getElementById("pw");
const previewBtn = document.getElementById("previewBtn");
const saveBtn = document.getElementById("saveBtn");
const stopBtn = document.getElementById("stopBtn");
const autoClose = document.getElementById("autoClose");
const statusEl = document.getElementById("status");
const resultsCard = document.getElementById("results");
const resultsTitle = document.getElementById("resultsTitle");
const tbody = document.getElementById("tbody");
const warningsEl = document.getElementById("warnings");

let selectedFile = null;
let previewHoldings = null;

function setStatus(html, cls) {
  statusEl.innerHTML = html ? '<div class="msg ' + cls + '">' + html + '</div>' : '';
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

function apiHeaders() {
  return {
    "Content-Type": "application/json",
    "X-MF-Token": CSRF_TOKEN,
  };
}

function setFile(f) {
  selectedFile = f;
  previewHoldings = null;
  saveBtn.disabled = true;
  fileLabel.textContent = f ? ('Selected: ' + f.name + ' (' + (f.size / 1024).toFixed(1) + ' KB)') : 'Drop your CAS PDF here, or click to browse';
}

drop.addEventListener("click", () => fileInput.click());
fileInput.addEventListener("change", () => setFile(fileInput.files[0] || null));
drop.addEventListener("dragover", e => { e.preventDefault(); drop.classList.add("active"); });
drop.addEventListener("dragleave", () => drop.classList.remove("active"));
drop.addEventListener("drop", e => {
  e.preventDefault();
  drop.classList.remove("active");
  if (e.dataTransfer.files[0]) setFile(e.dataTransfer.files[0]);
});

previewBtn.addEventListener("click", async () => {
  if (!selectedFile) return setStatus("Please select a CAS PDF first.", "err");
  previewBtn.disabled = true;
  saveBtn.disabled = true;
  setStatus("Parsing CAS PDF locally…", "warn");
  warningsEl.innerHTML = "";

  try {
    const buf = await selectedFile.arrayBuffer();
    const bytes = new Uint8Array(buf);
    let bin = "";
    for (let i = 0; i < bytes.length; i += 0x8000) {
      bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    const res = await fetch("/api/preview", {
      method: "POST",
      headers: apiHeaders(),
      body: JSON.stringify({ pdfBase64: btoa(bin), password: pwInput.value }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) throw new Error(data.error || "Failed to parse CAS PDF.");

    previewHoldings = data.holdings;
    resultsCard.style.display = "block";
    resultsTitle.textContent = "Found " + data.holdings.length + " active holding(s)" + (data.latest_nav_date ? " (as of " + data.latest_nav_date + ")" : "");
    tbody.innerHTML = data.holdings.map(h => {
      const plan = /direct/i.test(h.label) ? "Direct" : (/regular/i.test(h.label) ? "Regular" : "");
      return "<tr>"
        + "<td><code>" + escapeHtml(h.scheme_code || h.isin || "NAME") + "</code></td>"
        + "<td>" + escapeHtml(h.label) + (plan ? '<span class="badge">' + plan + '</span>' : '') + "</td>"
        + '<td class="num">' + Number(h.units).toLocaleString("en-IN", { maximumFractionDigits: 4 }) + "</td>"
        + '<td class="num">' + Number(h.invested).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + "</td>"
        + '<td class="num">' + Number(h.market_value).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + "</td>"
        + "</tr>";
    }).join("");

    if (data.warnings?.length) {
      warningsEl.innerHTML = data.warnings.map(w => '<div class="msg warn">' + escapeHtml(w) + '</div>').join("");
    }
    pwInput.value = "";
    saveBtn.disabled = false;
    setStatus("Preview ready. Review the table and click Save to holdings.csv.", "ok");
  } catch (err) {
    setStatus(escapeHtml(err.message), "err");
  } finally {
    previewBtn.disabled = false;
  }
});

saveBtn.addEventListener("click", async () => {
  if (!previewHoldings?.length) return;
  saveBtn.disabled = true;
  try {
    const shouldShutdown = Boolean(autoClose.checked);
    const res = await fetch("/api/save", {
      method: "POST",
      headers: apiHeaders(),
      body: JSON.stringify({ holdings: previewHoldings, shutdown: shouldShutdown }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) throw new Error(data.error || "Save failed.");
    const backupNote = data.backup_file ? " (previous file backed up to <code>" + escapeHtml(data.backup_file) + "</code>)" : "";
    if (shouldShutdown) {
      previewBtn.disabled = true;
      stopBtn.disabled = true;
      setStatus("Saved " + data.count + " holdings to <code>" + escapeHtml(data.holdings_file) + "</code>" + backupNote + " and shut down the local server. You can close this tab.", "ok");
    } else {
      setStatus("Saved " + data.count + " holdings to <code>" + escapeHtml(data.holdings_file) + "</code>" + backupNote + "! You can close this tab.", "ok");
    }
  } catch (err) {
    setStatus(escapeHtml(err.message), "err");
    saveBtn.disabled = false;
  }
});

stopBtn.addEventListener("click", async () => {
  stopBtn.disabled = true;
  previewBtn.disabled = true;
  saveBtn.disabled = true;
  try {
    await fetch("/api/shutdown", { method: "POST", headers: apiHeaders() });
  } catch {
    // connection may close immediately as server shuts down
  }
  setStatus("Local server stopped. You can close this tab.", "ok");
});
</script>
</body>
</html>`;
}

function readBody(req, maxBytes = MAX_UPLOAD_BYTES) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error(`Upload exceeds ${Math.round(maxBytes / (1024 * 1024))} MB limit.`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function hasValidToken(provided) {
  if (typeof provided !== "string" || provided.length !== SESSION_TOKEN.length) return false;
  return crypto.timingSafeEqual(Buffer.from(provided, "utf8"), Buffer.from(SESSION_TOKEN, "utf8"));
}

function getAllowedHosts(port) {
  return new Set([`${LOCAL_HOST}:${port}`, `localhost:${port}`]);
}

function getAllowedOrigins(port) {
  return new Set([`http://${LOCAL_HOST}:${port}`, `http://localhost:${port}`]);
}

function setSecurityHeaders(res) {
  for (const [header, value] of Object.entries(SECURITY_HEADERS)) {
    res.setHeader(header, value);
  }
}

function openInBrowser(url) {
  const [command, ...fixedArgs] = BROWSER_OPENERS[process.platform] || BROWSER_OPENERS.default;
  const args = [...fixedArgs, url];
  try {
    const opener = spawn(command, args, { stdio: "ignore", detached: true });
    opener.on("error", () => {
      // Ignore missing browser opener (e.g. headless environments)
    });
    opener.unref();
  } catch {
    // Non-fatal: URL is still printed to the terminal
  }
}

function shouldAutoOpenBrowser() {
  if (process.argv.includes(NO_OPEN_FLAG)) return false;
  if (process.env.NO_OPEN === "1" || process.env.CI) return false;
  return true;
}

function startUiServer() {
  const requestedPort = process.env.PORT !== undefined ? Number(process.env.PORT) : DEFAULT_PORT;
  const uiHtml = buildUiHtml(SESSION_TOKEN);
  let activePort = requestedPort;
  let shuttingDown = false;

  const scheduleShutdown = (server) => {
    if (shuttingDown) return;
    shuttingDown = true;
    setTimeout(() => {
      cleanupAllTempFiles();
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), FORCE_EXIT_TIMEOUT_MS).unref();
    }, SHUTDOWN_DELAY_MS);
  };

  const server = http.createServer(async (req, res) => {
    setSecurityHeaders(res);

    const sendJson = (status, obj) => {
      res.writeHead(status, { "Content-Type": CONTENT_TYPE_JSON });
      res.end(JSON.stringify(obj));
    };

    // Host header check prevents DNS rebinding attacks
    const host = String(req.headers.host || "").toLowerCase();
    if (!getAllowedHosts(activePort).has(host)) {
      sendJson(403, { ok: false, error: "Forbidden host." });
      return;
    }

    const urlPath = (req.url || ROUTES.ROOT).split("?")[0];

    if (req.method === "GET" && (urlPath === ROUTES.ROOT || urlPath === ROUTES.INDEX)) {
      res.writeHead(200, { "Content-Type": CONTENT_TYPE_HTML });
      res.end(uiHtml);
      return;
    }

    if (req.method === "POST") {
      // Same-origin + per-run CSRF token checks protect against cross-tab requests
      const origin = req.headers.origin;
      if (origin && !getAllowedOrigins(activePort).has(String(origin).toLowerCase())) {
        sendJson(403, { ok: false, error: "Forbidden origin." });
        return;
      }
      if (!hasValidToken(req.headers[CSRF_HEADER])) {
        sendJson(403, { ok: false, error: "Invalid or missing session token." });
        return;
      }
    }

    if (req.method === "POST" && urlPath === ROUTES.PREVIEW) {
      let tmpFile = null;
      try {
        const body = JSON.parse(await readBody(req, MAX_UPLOAD_BYTES));
        if (!body || typeof body.pdfBase64 !== "string" || !body.pdfBase64) {
          return sendJson(400, { ok: false, error: "Missing PDF data." });
        }
        if (body.password !== undefined && typeof body.password !== "string") {
          return sendJson(400, { ok: false, error: "Password must be a string." });
        }
        const pdfBuf = Buffer.from(body.pdfBase64, "base64");
        if (pdfBuf.subarray(0, PDF_MAGIC_BYTES.length).toString("ascii") !== PDF_MAGIC_BYTES) {
          return sendJson(400, { ok: false, error: "Uploaded file is not a valid PDF." });
        }
        const nonce = crypto.randomBytes(8).toString("hex");
        tmpFile = path.join(os.tmpdir(), `${TEMP_PDF_PREFIX}${process.pid}_${nonce}.pdf`);
        activeTempFiles.add(tmpFile);
        fs.writeFileSync(tmpFile, pdfBuf, { mode: PRIVATE_FILE_MODE });

        const parsed = await runCasImporter(tmpFile, body.password || "", true);
        const amfi = await getAmfiIndex(false).catch(() => null);
        if (amfi) {
          const filteredHoldings = [];
          let amfiEtfsSkipped = 0;
          for (const h of parsed.holdings) {
            if (!h.scheme_code && (h.isin || h.label)) {
              const resolved = await resolveSchemeIdentifier(h.isin || h.label, amfi);
              if (resolved.status === "resolved") {
                h.scheme_code = resolved.scheme_code;
                h.scheme = resolved.scheme_code;
              }
            }
            const upperIsin = h.isin ? String(h.isin).toUpperCase() : null;
            const match = amfi.schemes.find(
              (s) =>
                (h.scheme_code && s.scheme_code === String(h.scheme_code)) ||
                (upperIsin &&
                  ((s.isin_growth && s.isin_growth.toUpperCase() === upperIsin) ||
                    (s.isin_reinvest && s.isin_reinvest.toUpperCase() === upperIsin)))
            );
            if (match && AMFI_ETF_CATEGORY_RE.test(match.category || "")) {
              amfiEtfsSkipped++;
              continue;
            }
            filteredHoldings.push(h);
          }
          if (amfiEtfsSkipped > 0) {
            parsed.holdings = filteredHoldings;
            parsed.count = filteredHoldings.length;
            parsed.warnings = parsed.warnings || [];
            parsed.warnings.push(
              `Ignored ${amfiEtfsSkipped} additional ETF holding(s) identified via AMFI category.`
            );
          }
          if (parsed.holdings.length === 0) {
            return sendJson(400, {
              ok: false,
              error: "No mutual fund holdings remained after excluding ETFs/non-mutual-fund securities.",
            });
          }
        }
        sendJson(200, parsed);
      } catch (err) {
        sendJson(400, { ok: false, error: err.message });
      } finally {
        cleanupTempFile(tmpFile);
      }
      return;
    }

    if (req.method === "POST" && urlPath === ROUTES.SAVE) {
      try {
        const body = JSON.parse(await readBody(req, MAX_SAVE_BYTES));
        if (!body || !Array.isArray(body.holdings) || body.holdings.length === 0) {
          return sendJson(400, { ok: false, error: "No holdings to save." });
        }
        const rows: HoldingRow[] = [];
        for (const h of body.holdings) {
          const scheme = String(h?.scheme_code || h?.isin || h?.scheme || h?.label || "").trim();
          const units = Number(h?.units);
          const invested = Number(h?.invested || 0);
          if (!scheme || !Number.isFinite(units) || units <= 0 || !Number.isFinite(invested) || invested < 0) {
            return sendJson(400, { ok: false, error: "Invalid holding entry." });
          }
          rows.push({
            scheme,
            scheme_code: h?.scheme_code ? String(h.scheme_code).trim() : null,
            units: round(units, 4),
            invested: round(invested, 2),
            label: String(h?.label || "").trim(),
          });
        }
        let backupFile = null;
        if (fs.existsSync(HOLDINGS_FILE) && fs.statSync(HOLDINGS_FILE).size > 0) {
          const backupPath = `${HOLDINGS_FILE}${BACKUP_SUFFIX}`;
          fs.writeFileSync(backupPath, fs.readFileSync(HOLDINGS_FILE), { mode: PRIVATE_FILE_MODE });
          try {
            fs.chmodSync(backupPath, PRIVATE_FILE_MODE);
          } catch {
            // ignore on non-POSIX filesystems
          }
          backupFile = path.basename(backupPath);
        }
        writeHoldings(rows, DEFAULT_ID_COLUMN);
        sendJson(200, {
          ok: true,
          count: rows.length,
          holdings_file: HOLDINGS_FILE,
          backup_file: backupFile,
          shutting_down: Boolean(body.shutdown),
        });
        if (body.shutdown) scheduleShutdown(server);
      } catch (err) {
        sendJson(400, { ok: false, error: err.message });
      }
      return;
    }

    if (req.method === "POST" && urlPath === ROUTES.SHUTDOWN) {
      sendJson(200, { ok: true, shutting_down: true });
      scheduleShutdown(server);
      return;
    }

    sendJson(404, { ok: false, error: "Not found" });
  });

  server.requestTimeout = REQUEST_TIMEOUT_MS;
  server.listen(requestedPort, LOCAL_HOST, () => {
    const addr = server.address();
    activePort = typeof addr === "object" && addr ? addr.port : requestedPort;
    const url = `http://${LOCAL_HOST}:${activePort}`;
    console.log(`\nLocal CAS Importer running at ${url}`);
    console.log(`Target file: ${HOLDINGS_FILE}`);
    console.log("Host/Origin/CSRF checks enabled. Works offline (Wi-Fi off).");
    console.log("Press Ctrl+C when done (or keep 'Shut down after saving' checked).\n");
    if (shouldAutoOpenBrowser()) openInBrowser(url);
  });
}

startUiServer();
