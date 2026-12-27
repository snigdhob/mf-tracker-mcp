import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const UI_PATH = path.join(ROOT, "scripts", "ui.mjs");

function startUi(envOverrides = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [UI_PATH, "--no-open"], {
      env: { ...process.env, PORT: "0", ...envOverrides },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    let stderr = "";
    let resolved = false;
    const exitPromise = new Promise((res) => child.on("close", (code) => res(code)));

    const timer = setTimeout(() => {
      if (!resolved) {
        child.kill();
        reject(new Error(`UI server did not start in time. stderr=${stderr}`));
      }
    }, 5000);

    child.stdout.on("data", (chunk) => {
      output += chunk.toString();
      const match = output.match(/http:\/\/127\.0\.0\.1:(\d+)/);
      if (match && !resolved) {
        resolved = true;
        clearTimeout(timer);
        resolve({ child, port: Number(match[1]), exitPromise });
      }
    });
    child.stderr.on("data", (chunk) => (stderr += chunk.toString()));
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function request(port, method, urlPath, headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port, method, path: urlPath, headers }, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on("error", reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

function extractToken(html) {
  const m = html.match(/const CSRF_TOKEN = "([a-f0-9]+)"/);
  assert.ok(m, "Expected CSRF token in served HTML");
  return m[1];
}

test("UI serves hardened HTML and blocks bad Host, Origin, and CSRF tokens", async () => {
  const { child, port, exitPromise } = await startUi();
  try {
    const home = await request(port, "GET", "/");
    assert.equal(home.status, 200);
    assert.match(home.headers["content-security-policy"] || "", /default-src 'none'/);
    assert.equal(home.headers["x-content-type-options"], "nosniff");
    assert.equal(home.headers["x-frame-options"], "DENY");
    assert.equal(home.headers["referrer-policy"], "no-referrer");
    assert.equal(home.headers["cache-control"], "no-store");
    assert.match(home.body, /npm run import-cas/);
    const token = extractToken(home.body);

    const index = await request(port, "GET", "/index.html");
    assert.equal(index.status, 200);

    const notFound = await request(port, "GET", "/does-not-exist");
    assert.equal(notFound.status, 404);

    // DNS rebinding guard
    const badHost = await request(port, "GET", "/", { Host: "evil.example:80" });
    assert.equal(badHost.status, 403);

    // Cross-origin POST guard
    const badOrigin = await request(
      port,
      "POST",
      "/api/save",
      { Origin: "https://evil.example", "X-MF-Token": token, "Content-Type": "application/json" },
      JSON.stringify({ holdings: [] })
    );
    assert.equal(badOrigin.status, 403);

    // Missing & wrong CSRF token guards
    const missingToken = await request(
      port,
      "POST",
      "/api/save",
      { Origin: `http://127.0.0.1:${port}`, "Content-Type": "application/json" },
      JSON.stringify({ holdings: [] })
    );
    assert.equal(missingToken.status, 403);

    const wrongToken = await request(
      port,
      "POST",
      "/api/save",
      { Origin: `http://127.0.0.1:${port}`, "X-MF-Token": "0".repeat(token.length), "Content-Type": "application/json" },
      JSON.stringify({ holdings: [] })
    );
    assert.equal(wrongToken.status, 403);

    // Clean shutdown
    const stop = await request(port, "POST", "/api/shutdown", {
      Origin: `http://127.0.0.1:${port}`,
      "X-MF-Token": token,
    });
    assert.equal(stop.status, 200);
    assert.equal(await exitPromise, 0);
  } finally {
    if (!child.killed) child.kill();
  }
});

test("UI /api/preview validates PDF and runs import_cas.py cleanly with mocked casparser", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mf-tracker-ui-preview-"));
  const csvFile = path.join(tmpDir, "holdings.csv");
  fs.writeFileSync(
    path.join(tmpDir, "casparser.py"),
    `def read_cas_pdf(path, password):
    return {
        "investor_info": {"PAN": "ABCDE1234F"},
        "folios": [{
            "folio": "55555/01",
            "schemes": [{
                "scheme": "Parag Parikh Flexi Cap Direct Growth",
                "isin": "INF879O01027",
                "amfi": "122639",
                "close": "10",
                "valuation": {"cost": "500", "value": "800", "nav": "80", "date": "2026-12-26"}
            }]
        }]
    }
`,
    "utf8"
  );

  const pythonPath = process.env.PYTHONPATH
    ? `${tmpDir}${path.delimiter}${process.env.PYTHONPATH}`
    : tmpDir;
  const { child, port, exitPromise } = await startUi({
    MF_HOLDINGS_FILE: csvFile,
    PYTHONPATH: pythonPath,
  });

  try {
    const home = await request(port, "GET", "/");
    const token = extractToken(home.body);
    const headers = {
      Origin: `http://127.0.0.1:${port}`,
      "X-MF-Token": token,
      "Content-Type": "application/json",
    };

    const missingPdf = await request(port, "POST", "/api/preview", headers, JSON.stringify({ password: "pw" }));
    assert.equal(missingPdf.status, 400);

    const notPdf = await request(
      port,
      "POST",
      "/api/preview",
      headers,
      JSON.stringify({ pdfBase64: Buffer.from("not a pdf").toString("base64"), password: "pw" })
    );
    assert.equal(notPdf.status, 400);
    assert.match(JSON.parse(notPdf.body).error, /not a valid PDF/i);

    const validPdf = await request(
      port,
      "POST",
      "/api/preview",
      headers,
      JSON.stringify({ pdfBase64: Buffer.from("%PDF-1.4\n%test\n").toString("base64"), password: "pw" })
    );
    assert.equal(validPdf.status, 200);
    const parsed = JSON.parse(validPdf.body);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.count, 1);
    assert.equal(parsed.holdings[0].scheme_code, "122639");
    assert.equal(validPdf.body.includes("ABCDE1234F"), false);
    assert.equal(validPdf.body.includes("55555/01"), false);
    assert.equal(fs.existsSync(csvFile), false, "preview must be dry-run");

    const badJson = await request(port, "POST", "/api/preview", headers, "{bad json");
    assert.equal(badJson.status, 400);

    const nonStringPw = await request(
      port,
      "POST",
      "/api/preview",
      headers,
      JSON.stringify({ pdfBase64: Buffer.from("%PDF-1.4\n").toString("base64"), password: { a: 1 } })
    );
    assert.equal(nonStringPw.status, 400);
    assert.match(JSON.parse(nonStringPw.body).error, /string/i);

    await request(port, "POST", "/api/shutdown", {
      Origin: `http://127.0.0.1:${port}`,
      "X-MF-Token": token,
    });
    assert.equal(await exitPromise, 0);
  } finally {
    if (!child.killed) child.kill();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("UI survives early importer exit (no EPIPE crash) and cleans up temp PDF on demat error", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mf-tracker-ui-epipe-"));
  const earlyExitBin = path.join(tmpDir, "early-exit.sh");
  fs.writeFileSync(earlyExitBin, '#!/bin/sh\necho \'{"ok":false,"error":"casparser missing"}\'\nexit 1\n', { mode: 0o755 });

  const { child, port, exitPromise } = await startUi({ PYTHON_BIN: earlyExitBin });
  try {
    const home = await request(port, "GET", "/");
    const token = extractToken(home.body);
    const headers = {
      Origin: `http://127.0.0.1:${port}`,
      "X-MF-Token": token,
      "Content-Type": "application/json",
    };

    const beforeTmp = new Set(fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith("mf_cas_")));
    const res = await request(
      port,
      "POST",
      "/api/preview",
      headers,
      JSON.stringify({ pdfBase64: Buffer.from("%PDF-1.4\n%test\n").toString("base64"), password: "secret" })
    );
    assert.equal(res.status, 400);
    assert.match(JSON.parse(res.body).error, /casparser missing/);

    // Verify server is still alive and no leftover temp PDF exists
    const afterTmp = fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith("mf_cas_") && !beforeTmp.has(f));
    assert.deepEqual(afterTmp, []);

    const stop = await request(port, "POST", "/api/shutdown", {
      Origin: `http://127.0.0.1:${port}`,
      "X-MF-Token": token,
    });
    assert.equal(stop.status, 200);
    assert.equal(await exitPromise, 0);
  } finally {
    if (!child.killed) child.kill();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("UI /api/preview filters ETFs by AMFI category while keeping ETF FoFs", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mf-tracker-ui-etf-"));
  const dataDir = path.join(tmpDir, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(
    path.join(dataDir, "amfi_cache.json"),
    JSON.stringify({
      version: 2,
      fetched_at: Date.now(),
      schemes: [
        {
          scheme_code: "149780",
          scheme_name: "Aditya Birla Sun Life Silver ETF FOF - Direct Plan - Growth",
          isin_growth: "INF209KB19Y1",
          isin_reinvest: null,
          nav: 15,
          nav_date: "26-Dec-2026",
          amc: "ABSL",
          category: "Open Ended Schemes(Fund of Funds Scheme (Domestic) - Fund of Funds Scheme (Domestic))",
        },
        {
          scheme_code: "114984",
          scheme_name: "Motilal Oswal Nasdaq 100 ETF",
          isin_growth: "INF247L01AP3",
          isin_reinvest: null,
          nav: 170,
          nav_date: "26-Dec-2026",
          amc: "Motilal Oswal",
          category: "Open Ended Schemes(Other Scheme - Other  ETFs)",
        },
        {
          scheme_code: "140001",
          scheme_name: "Sample Gold ETF",
          isin_growth: "INF000G01001",
          isin_reinvest: null,
          nav: 60,
          nav_date: "26-Dec-2026",
          amc: "Sample AMC",
          category: "Open Ended Schemes(Exchange Traded Funds (ETFs) - Gold ETF)",
        },
      ],
    }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(tmpDir, "casparser.py"),
    `def read_cas_pdf(path, password):
    return {
        "file_type": "NSDL",
        "accounts": [{
            "type": "CDSL Demat Account",
            "mutual_funds": [
                {"name": "MOTILAL OSWAL AMC LTD#MOTILAL OSWAL MF MOTILAL OSWAL NASDAQ 100", "isin": "INF247L01AP3", "balance": "10", "nav": "170", "value": "1700", "total_cost": "1000"},
                {"name": "SAMPLE GOLD", "isin": "INF000G01001", "balance": "5", "nav": "60", "value": "300", "total_cost": "250"},
                {"name": "ABSL Silver ETF FOF Direct Growth", "isin": "INF209KB19Y1", "amfi": "149780", "balance": "50", "nav": "15", "value": "750", "total_cost": "500"}
            ]
        }]
    }
`,
    "utf8"
  );

  const pythonPath = process.env.PYTHONPATH
    ? `${tmpDir}${path.delimiter}${process.env.PYTHONPATH}`
    : tmpDir;
  const { child, port, exitPromise } = await startUi({
    MF_DATA_DIR: dataDir,
    PYTHONPATH: pythonPath,
  });

  try {
    const home = await request(port, "GET", "/");
    const token = extractToken(home.body);
    const headers = {
      Origin: `http://127.0.0.1:${port}`,
      "X-MF-Token": token,
      "Content-Type": "application/json",
    };
    const res = await request(
      port,
      "POST",
      "/api/preview",
      headers,
      JSON.stringify({ pdfBase64: Buffer.from("%PDF-1.4\n%test\n").toString("base64"), password: "pw" })
    );
    assert.equal(res.status, 200);
    const parsed = JSON.parse(res.body);
    assert.equal(parsed.count, 1);
    assert.equal(parsed.holdings[0].scheme_code, "149780");
    assert.ok(parsed.warnings.some((w) => /Ignored 2 .*ETF/i.test(w)));

    await request(port, "POST", "/api/shutdown", {
      Origin: `http://127.0.0.1:${port}`,
      "X-MF-Token": token,
    });
    assert.equal(await exitPromise, 0);
  } finally {
    if (!child.killed) child.kill();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("UI /api/save validates entries, writes CSV, and supports auto-shutdown", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mf-tracker-ui-save-"));
  const csvFile = path.join(tmpDir, "holdings.csv");
  const { child, port, exitPromise } = await startUi({ MF_HOLDINGS_FILE: csvFile });

  try {
    const home = await request(port, "GET", "/");
    const token = extractToken(home.body);
    const headers = {
      Origin: `http://127.0.0.1:${port}`,
      "X-MF-Token": token,
      "Content-Type": "application/json",
    };

    const empty = await request(port, "POST", "/api/save", headers, JSON.stringify({ holdings: [] }));
    assert.equal(empty.status, 400);

    const badRow = await request(
      port,
      "POST",
      "/api/save",
      headers,
      JSON.stringify({ holdings: [{ scheme: "122639", units: -1, invested: 100 }] })
    );
    assert.equal(badRow.status, 400);

    const saveKeepAlive = await request(
      port,
      "POST",
      "/api/save",
      headers,
      JSON.stringify({
        holdings: [{ scheme_code: "122639", units: 10.12345, invested: 5000.5, label: "PPFAS Flexi Cap" }],
        shutdown: false,
      })
    );
    assert.equal(saveKeepAlive.status, 200);
    const firstSave = JSON.parse(saveKeepAlive.body);
    assert.equal(firstSave.shutting_down, false);
    assert.equal(firstSave.backup_file, null);
    const firstContent = "scheme,units,invested,label\n122639,10.1235,5000.5,PPFAS Flexi Cap\n";
    assert.equal(fs.readFileSync(csvFile, "utf8"), firstContent);
    assert.equal(fs.existsSync(`${csvFile}.bak`), false);

    const saveAndClose = await request(
      port,
      "POST",
      "/api/save",
      headers,
      JSON.stringify({
        holdings: [{ scheme_code: "120465", units: 2.5, invested: 1000, label: "Axis Bluechip" }],
        shutdown: true,
      })
    );
    assert.equal(saveAndClose.status, 200);
    const secondSave = JSON.parse(saveAndClose.body);
    assert.equal(secondSave.shutting_down, true);
    assert.equal(secondSave.backup_file, "holdings.csv.bak");
    assert.equal(await exitPromise, 0);
    assert.equal(
      fs.readFileSync(csvFile, "utf8"),
      "scheme,units,invested,label\n120465,2.5,1000,Axis Bluechip\n"
    );
    assert.equal(fs.readFileSync(`${csvFile}.bak`, "utf8"), firstContent);
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(`${csvFile}.bak`).mode & 0o777, 0o600);
    }
  } finally {
    if (!child.killed) child.kill();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
