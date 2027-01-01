import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  buildBreakdown,
  parseAmfiText,
  resolveSchemeIdentifier,
  round,
  writeHoldings,
} from "../server.mts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const SERVER_PATH = path.join(ROOT, "server.mts");

function runMcpSession(lines, envOverrides = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SERVER_PATH], {
      env: { ...process.env, ...envOverrides },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString()));
    child.stderr.on("data", (d) => (stderr += d.toString()));
    child.on("error", reject);
    child.on("close", (code) => {
      const messages = stdout
        .split(/\r?\n/)
        .filter(Boolean)
        .map((l) => JSON.parse(l));
      resolve({ code, messages, stderr });
    });
    for (const line of lines) {
      child.stdin.write(typeof line === "string" ? line + "\n" : JSON.stringify(line) + "\n");
    }
    child.stdin.end();
  });
}

test("round handles finite numbers and nulls cleanly", () => {
  assert.equal(round(12.3456, 2), 12.35);
  assert.equal(round(1.234567, 4), 1.2346);
  assert.equal(round(null, 2), null);
  assert.equal(round(Number.NaN, 2), null);
});

test("parseAmfiText parses AMC, category, 6-col and 8-col scheme rows", () => {
  const sample = [
    "Scheme Code;ISIN Div Payout/ISIN Growth;ISIN Div Reinvestment;Scheme Name;Net Asset Value;Date",
    "Open Ended Schemes(Equity Scheme - Flexi Cap Fund)",
    "PPFAS Mutual Fund",
    "122639;INF879O01027;-;Parag Parikh Flexi Cap Fund - Direct Plan - Growth;85.1234;26-Dec-2026",
    "122640;INF879O01019;-;Parag Parikh Flexi Cap Fund;Regular Plan;Growth;79.45;26-Dec-2026",
    "bad;row;too;short",
  ].join("\n");

  const parsed = parseAmfiText(sample);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].scheme_code, "122639");
  assert.equal(parsed[0].amc, "PPFAS Mutual Fund");
  assert.match(parsed[0].category, /Flexi Cap/);
  assert.equal(parsed[0].nav, 85.1234);
  assert.equal(parsed[1].scheme_name, "Parag Parikh Flexi Cap Fund - Regular Plan - Growth");
  assert.equal(parsed[1].plan, "Regular Plan");
  assert.equal(parsed[1].option, "Growth");
});

test("buildBreakdown computes plan, asset class, and AMC percentages", () => {
  const rows = [
    { current_value: 750, plan: "Direct", asset_class: "Equity", fund_house: "AMC A" },
    { current_value: 250, plan: "Regular", asset_class: "Debt", fund_house: "AMC B" },
  ];
  const breakdown = buildBreakdown(rows, 1000);
  assert.equal(breakdown.by_plan.Direct.pct, 75);
  assert.equal(breakdown.by_plan.Regular.pct, 25);
  assert.equal(breakdown.by_asset_class.Equity.value, 750);
  assert.equal(breakdown.by_amc["AMC B"].count, 1);
});

test("resolveSchemeIdentifier resolves code, ISIN, and plain name without touching cache", async () => {
  const resolvedCache = path.join(ROOT, "data", "resolved_cache.json");
  const beforeStat = fs.existsSync(resolvedCache) ? fs.statSync(resolvedCache).mtimeMs : null;

  const mockAmfi = {
    fetched_at: Date.now(),
    schemes: [
      {
        scheme_code: "122639",
        scheme_name: "Parag Parikh Flexi Cap Fund - Direct Plan - Growth",
        isin_growth: "INF879O01027",
        isin_reinvest: null,
        nav: 85.12,
        nav_date: "26-Dec-2026",
        amc: "PPFAS Mutual Fund",
      },
      {
        scheme_code: "122640",
        scheme_name: "Parag Parikh Flexi Cap Fund - Regular Plan - Growth",
        isin_growth: "INF879O01019",
        isin_reinvest: null,
        nav: 79.45,
        nav_date: "26-Dec-2026",
        amc: "PPFAS Mutual Fund",
      },
    ],
  };

  const byCode = await resolveSchemeIdentifier("122639", mockAmfi);
  assert.equal(byCode.status, "resolved");
  assert.equal(byCode.scheme_code, "122639");
  assert.equal(byCode.matched_by, "scheme_code");

  const byIsin = await resolveSchemeIdentifier("inf879o01027", mockAmfi);
  assert.equal(byIsin.status, "resolved");
  assert.equal(byIsin.scheme_code, "122639");
  assert.equal(byIsin.matched_by, "isin");

  const missingIsin = await resolveSchemeIdentifier("INF000000000", mockAmfi);
  assert.equal(missingIsin.status, "not_found");

  const byName = await resolveSchemeIdentifier("parag parikh flexi cap direct growth", mockAmfi);
  assert.equal(byName.status, "resolved");
  assert.equal(byName.scheme_code, "122639");

  const punctOnly = await resolveSchemeIdentifier("---", mockAmfi);
  assert.equal(punctOnly.status, "not_found");

  const empty = await resolveSchemeIdentifier("   ", mockAmfi);
  assert.equal(empty.status, "error");

  const afterStat = fs.existsSync(resolvedCache) ? fs.statSync(resolvedCache).mtimeMs : null;
  assert.equal(afterStat, beforeStat, "resolveSchemeIdentifier with amfiOverride must not write resolved_cache.json");
});

test("legacy --ui flag exits non-zero and points to scripts/ui.mts", async () => {
  const result = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SERVER_PATH, "--ui"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (d) => (stderr += d.toString()));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stderr }));
  });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /scripts\/ui\.mts/);
});

test("MCP stdio handles initialize, ping, tools/list, errors, and malformed JSON", async () => {
  const { code, messages } = await runMcpSession([
    "{not valid json",
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } },
    { jsonrpc: "2.0", id: 2, method: "ping" },
    { jsonrpc: "2.0", id: 3, method: "tools/list" },
    { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "nonexistent_tool", arguments: {} } },
    { jsonrpc: "2.0", id: 5, method: "unknown/method" },
  ]);

  assert.equal(code, 0);
  assert.equal(messages[0].error.code, -32700);
  assert.equal(messages[1].result.protocolVersion, "2025-03-26");
  assert.equal(messages[1].result.serverInfo.name, "mf-tracker-mcp");
  assert.deepEqual(messages[2].result, {});
  assert.equal(messages[3].result.tools.length, 6);
  const toolNames = messages[3].result.tools.map((t) => t.name);
  assert.deepEqual(toolNames, [
    "search_schemes",
    "get_nav",
    "get_portfolio",
    "get_nav_history",
    "upsert_holding",
    "remove_holding",
  ]);
  assert.equal(messages[4].error.code, -32601);
  assert.equal(messages[5].error.code, -32601);
});

test("MCP upsert_holding and remove_holding round-trip with formula guard, 0600 mode, and basename path", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mf-tracker-srv-"));
  const csvFile = path.join(tmpDir, "my_holdings.csv");
  try {
    const { code, messages } = await runMcpSession(
      [
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "upsert_holding",
            arguments: {
              scheme: "122639",
              units: 12.34567,
              invested: 1000.5,
              label: '=EVIL("formula")',
            },
          },
        },
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "upsert_holding",
            arguments: { scheme: "122639", units: -5, invested: 100 },
          },
        },
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "remove_holding", arguments: { scheme: "999999" } },
        },
        {
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: "remove_holding", arguments: { scheme: "122639" } },
        },
      ],
      { MF_HOLDINGS_FILE: csvFile }
    );

    assert.equal(code, 0);
    const added = JSON.parse(messages[0].result.content[0].text);
    assert.equal(added.action, "added");
    assert.equal(added.holding.units, 12.3457);
    assert.equal(added.holdings_file, "my_holdings.csv");
    assert.equal(messages[0].result.content[0].text.includes(tmpDir), false);

    assert.equal(messages[1].result.isError, true);

    const miss = JSON.parse(messages[2].result.content[0].text);
    assert.equal(miss.removed, false);

    const removed = JSON.parse(messages[3].result.content[0].text);
    assert.equal(removed.removed, true);
    assert.equal(removed.holdings_file, "my_holdings.csv");
    assert.equal(removed.total_holdings, 0);

    // Check 0o600 permissions
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(csvFile).mode & 0o777, 0o600);
    }

    // Re-add formula label and verify neutralization in raw CSV
    await runMcpSession(
      [
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "upsert_holding",
            arguments: { scheme: "122639", units: 1, invested: 100, label: "=SUM(A1:A2)" },
          },
        },
      ],
      { MF_HOLDINGS_FILE: csvFile }
    );
    const csvContent = fs.readFileSync(csvFile, "utf8");
    assert.match(csvContent, /122639,1,100,'=SUM\(A1:A2\)/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("readHoldings rejects trailing garbage like 12abc and honors comments and quoted commas", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mf-tracker-csv-"));
  const badCsv = path.join(tmpDir, "bad.csv");
  const goodCsv = path.join(tmpDir, "good.csv");
  try {
    fs.writeFileSync(badCsv, "scheme,units,invested,label\n122639,12abc,100,Bad\n", "utf8");
    const badRes = await runMcpSession(
      [{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_portfolio", arguments: {} } }],
      { MF_HOLDINGS_FILE: badCsv, MF_DATA_DIR: path.join(tmpDir, "data") }
    );
    assert.equal(badRes.messages[0].result.isError, true);
    assert.match(badRes.messages[0].result.content[0].text, /Invalid units/);

    const missingColCsv = path.join(tmpDir, "missing.csv");
    fs.writeFileSync(missingColCsv, "foo,bar\n1,2\n", "utf8");
    const missRes = await runMcpSession(
      [{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_portfolio", arguments: {} } }],
      { MF_HOLDINGS_FILE: missingColCsv, MF_DATA_DIR: path.join(tmpDir, "data") }
    );
    assert.equal(missRes.messages[0].result.isError, true);
    assert.match(missRes.messages[0].result.content[0].text, /units/);

    fs.writeFileSync(
      goodCsv,
      '# comment line\nscheme,units,invested,label\n122639,10,500,"Fund, Direct"\n',
      "utf8"
    );
    const okRes = await runMcpSession(
      [{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "remove_holding", arguments: { scheme: "122639" } } }],
      { MF_HOLDINGS_FILE: goodCsv, MF_DATA_DIR: path.join(tmpDir, "data") }
    );
    assert.equal(JSON.parse(okRes.messages[0].result.content[0].text).removed, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("MCP get_portfolio and get_nav_history compute P&L, breakdown, and CAGR offline via MF_DATA_DIR", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mf-tracker-port-"));
  const csvFile = path.join(tmpDir, "holdings.csv");
  const dataDir = path.join(tmpDir, "data");
  fs.mkdirSync(dataDir, { recursive: true });

  const now = Date.now();
  fs.writeFileSync(
    csvFile,
    "scheme,units,invested,label\n122639,10,500,PPFAS Direct\n120465,5,250,Debt Regular\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(dataDir, "mfapi_122639.json"),
    JSON.stringify({
      fetched_at: now,
      data: {
        meta: {
          scheme_name: "Parag Parikh Flexi Cap Fund - Direct Plan - Growth",
          fund_house: "PPFAS Mutual Fund",
          scheme_category: "Equity Scheme - Flexi Cap Fund",
        },
        data: [
          { date: "26-12-2026", nav: "100.00" },
          { date: "25-12-2026", nav: "90.00" },
          { date: "26-12-2025", nav: "50.00" },
        ],
      },
    }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(dataDir, "mfapi_120465.json"),
    JSON.stringify({
      fetched_at: now,
      data: {
        meta: {
          scheme_name: "Sample Liquid Fund - Regular Plan - Growth",
          fund_house: "Sample AMC",
          scheme_category: "Debt Scheme - Liquid Fund",
        },
        data: [
          { date: "20-12-2026", nav: "100.00" },
          { date: "19-12-2026", nav: "100.00" },
        ],
      },
    }),
    "utf8"
  );

  try {
    const { code, messages } = await runMcpSession(
      [
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_portfolio", arguments: {} } },
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get_nav_history", arguments: { scheme: "122639", period: "1y" } } },
      ],
      { MF_HOLDINGS_FILE: csvFile, MF_DATA_DIR: dataDir }
    );

    assert.equal(code, 0);
    const portfolio = JSON.parse(messages[0].result.content[0].text);
    assert.equal(portfolio.holdings_file, "holdings.csv");
    assert.equal(portfolio.totals.invested, 750);
    assert.equal(portfolio.totals.current_value, 1500);
    assert.equal(portfolio.totals.pnl, 750);
    assert.equal(portfolio.totals.pnl_pct, 100);
    assert.equal(portfolio.totals.day_change, 100);
    assert.equal(portfolio.summary.by_plan.Direct.value, 1000);
    assert.equal(portfolio.summary.by_plan.Regular.value, 500);
    assert.equal(portfolio.summary.by_asset_class.Equity.value, 1000);
    assert.equal(portfolio.summary.by_asset_class.Debt.value, 500);
    assert.equal(portfolio.holdings[0].weight_pct, 66.67);
    assert.ok(portfolio.holdings[0].cagr_1y > 90);
    assert.equal(portfolio.holdings[0].cagr_3y, null);
    assert.equal(portfolio.holdings[0].cagr_5y, null);
    assert.equal(portfolio.holdings[1].weight_pct, 33.33);
    assert.equal(portfolio.holdings[1].cagr_1y, null);
    assert.ok(portfolio.warnings.some((w) => /lags latest|days old/i.test(w)));

    const history = JSON.parse(messages[1].result.content[0].text);
    assert.equal(history.latest_nav, 100);
    assert.equal(history.trailing_returns["1y"].abs_return_pct, 100);
    assert.ok(history.trailing_returns["1y"].cagr_pct > 90);
    assert.equal(history.points.length, 3);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("server.mts remains strictly free of HTTP server, upload, and subprocess code", () => {
  const source = fs.readFileSync(SERVER_PATH, "utf8");
  for (const forbidden of ["node:http", "node:os", "node:child_process", "import_cas.py", "UI_HTML", "startUiServer"]) {
    assert.equal(source.includes(forbidden), false, `server.mts should not contain ${forbidden}`);
  }
  assert.equal(typeof writeHoldings, "function");
});

test("MCP get_portfolio and get_nav prefer fresher AMFI NAV when mfapi.in lags", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mf-tracker-amfi-newer-"));
  const csvFile = path.join(tmpDir, "holdings.csv");
  const dataDir = path.join(tmpDir, "data");
  fs.mkdirSync(dataDir, { recursive: true });

  const now = Date.now();
  fs.writeFileSync(
    csvFile,
    "scheme,units,invested,label\n118955,41.489,100094.99,HDFC Flexi Cap Direct Growth\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(dataDir, "amfi_cache.json"),
    JSON.stringify({
      version: 2,
      fetched_at: now,
      schemes: [
        {
          scheme_code: "118955",
          scheme_name: "HDFC Flexi Cap Fund - Direct Plan - Growth Option",
          isin_growth: "INF179K01UT0",
          isin_reinvest: null,
          nav: 2430.255,
          nav_date: "31-Dec-2026",
          amc: "HDFC Mutual Fund",
          category: "Open Ended Schemes(Equity Scheme - Flexi Cap Fund)",
        },
      ],
    }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(dataDir, "mfapi_118955.json"),
    JSON.stringify({
      fetched_at: now,
      data: {
        meta: {
          scheme_name: "HDFC Flexi Cap Fund - Direct Plan - Growth Option",
          fund_house: "HDFC Mutual Fund",
          scheme_category: "Equity Scheme - Flexi Cap Fund",
        },
        data: [
          { date: "24-12-2026", nav: "2425.275" },
          { date: "23-12-2026", nav: "2446.149" },
        ],
      },
    }),
    "utf8"
  );

  try {
    const { code, messages } = await runMcpSession(
      [
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_portfolio", arguments: {} } },
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get_nav", arguments: { scheme: "118955" } } },
      ],
      { MF_HOLDINGS_FILE: csvFile, MF_DATA_DIR: dataDir }
    );
    assert.equal(code, 0);

    const portfolio = JSON.parse(messages[0].result.content[0].text);
    assert.equal(portfolio.latest_nav_date, "2026-12-31");
    assert.equal(portfolio.holdings[0].nav, 2430.255);
    assert.equal(portfolio.holdings[0].current_value, 100828.85);
    assert.equal(portfolio.holdings[0].day_change, null);
    assert.ok(portfolio.warnings.some((w) => /fresher AMFI NAV/i.test(w)));

    const nav = JSON.parse(messages[1].result.content[0].text);
    assert.equal(nav.source, "amfi_newer");
    assert.equal(nav.nav_date, "2026-12-31");
    assert.equal(nav.nav, 2430.255);
    assert.equal(nav.day_change, null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
