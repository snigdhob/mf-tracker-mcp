#!/usr/bin/env node
/**
 * Lightweight local Mutual Fund Portfolio Tracker MCP server (zero dependencies).
 *
 * Reads holdings from holdings.csv (supports AMFI scheme_code, ISIN, OR plain
 * fund name) and fetches public NAV data from:
 *   - AMFI NAVAll.txt (https://www.amfiindia.com/spages/NAVAll.txt)
 *   - mfapi.in (https://api.mfapi.in/mf/{scheme_code})
 *
 * Modes:
 *   node server.mts          # MCP stdio server (default)
 *   node server.mts --check  # Validate & resolve holdings.csv in the terminal
 *
 * The optional local drag-and-drop CAS PDF uploader lives separately in
 * scripts/ui.mts (`npm run ui`) so this file stays strictly MCP-only.
 */

import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

export interface HoldingRow {
  scheme: string;
  scheme_code: string | null;
  units: number;
  invested: number;
  label: string;
}

export interface AmfiScheme {
  scheme_code: string;
  isin_growth: string | null;
  isin_reinvest: string | null;
  scheme_name: string;
  plan: string | null;
  option: string | null;
  nav: number | null;
  nav_date: string;
  amc: string | null;
  category: string | null;
}

export interface AmfiIndex {
  version?: number;
  fetched_at: number;
  schemes: AmfiScheme[];
  stale?: boolean;
  error?: string;
}

export interface ResolveResult {
  status: "resolved" | "not_found" | "ambiguous" | "error";
  scheme_code?: string;
  scheme_name?: string;
  isin?: string | null;
  nav?: number | null;
  nav_date?: string;
  matched_by?: string;
  query?: string;
  error?: string;
  candidates?: Array<{
    scheme_code: string;
    scheme_name: string;
    isin: string | null;
    nav: number | null;
    nav_date: string;
  }>;
}

export interface BreakdownEntry {
  value: number | null;
  pct: number | null;
  count: number;
}

export interface PortfolioBreakdownRow {
  current_value?: number | null;
  plan?: string;
  asset_class?: string;
  fund_house?: string | null;
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const MCP_SERVER_NAME = "mf-tracker-mcp";
const MCP_SERVER_VERSION = "1.1.0";
const USER_AGENT = `${MCP_SERVER_NAME}/1.1`;
const DEFAULT_HOLDINGS_FILENAME = "holdings.csv";
const DEFAULT_ID_COLUMN = "scheme";
const LEGACY_ID_COLUMN = "scheme_code";
const CSV_HEADER_LINE = "scheme,units,invested,label\n";
const PRIVATE_DIR_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;
const FORMULA_PREFIX_RE = /^[=+\-@\t\r]/;
const CLI_FLAGS = { CHECK: "--check", UI: "--ui" } as const;
const JSONRPC_ERROR = {
  PARSE: -32700,
  METHOD_NOT_FOUND: -32601,
  INTERNAL: -32603,
} as const;
const PLAN = { DIRECT: "Direct", REGULAR: "Regular", UNKNOWN: "Unknown" } as const;
const ASSET_CLASS = {
  ARBITRAGE: "Hybrid / Arbitrage",
  EQUITY: "Equity",
  DEBT: "Debt",
  HYBRID: "Hybrid",
  OTHER: "Other",
};

export const HOLDINGS_FILE =
  process.env.MF_HOLDINGS_FILE || path.join(__dirname, DEFAULT_HOLDINGS_FILENAME);
const DATA_DIR = process.env.MF_DATA_DIR || path.join(__dirname, "data");
const AMFI_CACHE_FILE = path.join(DATA_DIR, "amfi_cache.json");
const RESOLVED_CACHE_FILE = path.join(DATA_DIR, "resolved_cache.json");
const AMFI_URL = "https://www.amfiindia.com/spages/NAVAll.txt";
const MFAPI_BASE = "https://api.mfapi.in/mf";
const AMFI_CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
const MFAPI_CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours (NAVs update once/day)
const REQUEST_TIMEOUT_MS = 35000;
const MAX_RESPONSE_BYTES = 25 * 1024 * 1024; // 25 MB safety cap
const MFAPI_CONCURRENCY = 2;
const SUPPORTED_PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];

// In-memory cache for mfapi.in responses
const mfApiMemCache = new Map();

// ---------------------------------------------------------------------------
// Helpers: Permissions, HTTP, Concurrency, Dates, Numbers
// ---------------------------------------------------------------------------

function chmodSafe(targetPath, mode) {
  try {
    fs.chmodSync(targetPath, mode);
  } catch {
    // ignore on platforms/filesystems that don't support POSIX modes
  }
}

function writePrivateFile(filePath, content, dirMode = PRIVATE_DIR_MODE) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: dirMode });
  chmodSafe(dir, dirMode);
  fs.writeFileSync(filePath, content, { encoding: "utf8", mode: PRIVATE_FILE_MODE });
  chmodSafe(filePath, PRIVATE_FILE_MODE);
}

async function fetchText(url, timeoutMs = REQUEST_TIMEOUT_MS, retries = 1, maxBytes = MAX_RESPONSE_BYTES) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        signal: controller.signal,
        headers: { "User-Agent": USER_AGENT },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);

      const contentLength = Number(res.headers.get("content-length") || 0);
      if (contentLength > maxBytes) {
        throw new Error(`Response from ${url} exceeds ${Math.round(maxBytes / (1024 * 1024))} MB limit`);
      }

      if (!res.body) {
        const text = await res.text();
        if (Buffer.byteLength(text, "utf8") > maxBytes) {
          throw new Error(`Response from ${url} exceeds ${Math.round(maxBytes / (1024 * 1024))} MB limit`);
        }
        return text;
      }

      const reader = res.body.getReader();
      const chunks = [];
      let total = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error(`Response from ${url} exceeds ${Math.round(maxBytes / (1024 * 1024))} MB limit`);
        }
        chunks.push(Buffer.from(value));
      }
      return Buffer.concat(chunks).toString("utf8");
    } catch (err) {
      lastErr = err;
      if (attempt < retries) await new Promise((r) => setTimeout(r, 500));
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr;
}

async function fetchJson(url, timeoutMs = REQUEST_TIMEOUT_MS) {
  return JSON.parse(await fetchText(url, timeoutMs));
}

async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let nextIdx = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const idx = nextIdx++;
      if (idx >= items.length) break;
      results[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

const MONTHS = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
  jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
};

function parseDate(dateStr) {
  if (!dateStr) return null;
  const s = String(dateStr).trim();
  let m = s.match(/^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/);
  if (m) {
    const mon = MONTHS[m[2].toLowerCase()];
    if (mon !== undefined) return new Date(Date.UTC(+m[3], mon, +m[1]));
  }
  m = s.match(/^(\d{1,2})-(\d{1,2})-(\d{4})$/);
  if (m) return new Date(Date.UTC(+m[3], +m[2] - 1, +m[1]));
  m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (m) return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

function toIsoDate(d) {
  return d ? d.toISOString().slice(0, 10) : null;
}

export function round(n: number | null | undefined, digits = 2): number | null {
  if (n === null || n === undefined || !Number.isFinite(n)) return null;
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

function daysBetween(olderDate, newerDate) {
  return Math.round((newerDate.getTime() - olderDate.getTime()) / (24 * 60 * 60 * 1000));
}

function isNumericCode(s) {
  return /^\d+$/.test(String(s ?? "").trim());
}

function isIsin(s) {
  return /^[A-Z]{2}[A-Z0-9]{10}$/i.test(String(s ?? "").trim());
}

// ---------------------------------------------------------------------------
// CSV Holdings Storage (supports `scheme`, `scheme_code`, `isin`, `scheme_name`)
// ---------------------------------------------------------------------------

function parseCsvLine(line) {
  const fields = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      fields.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  fields.push(cur);
  return fields;
}

function escapeCsvField(value) {
  let s = String(value ?? "");
  // Neutralize spreadsheet formula injection prefixes for Excel/Sheets safety
  if (s && FORMULA_PREFIX_RE.test(s)) {
    s = "'" + s;
  }
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function ensureHoldingsFile() {
  if (!fs.existsSync(HOLDINGS_FILE)) {
    fs.mkdirSync(path.dirname(HOLDINGS_FILE), { recursive: true });
    fs.writeFileSync(HOLDINGS_FILE, CSV_HEADER_LINE, { encoding: "utf8", mode: PRIVATE_FILE_MODE });
    chmodSafe(HOLDINGS_FILE, PRIVATE_FILE_MODE);
  }
}

function detectHoldingsHeader() {
  ensureHoldingsFile();
  const raw = fs.readFileSync(HOLDINGS_FILE, "utf8");
  const first = raw.split(/\r?\n/).find((l) => l.trim() && !l.trim().startsWith("#"));
  if (!first) return DEFAULT_ID_COLUMN;
  const cols = parseCsvLine(first).map((h) => h.trim().toLowerCase());
  if (cols.includes(DEFAULT_ID_COLUMN)) return DEFAULT_ID_COLUMN;
  if (cols.includes(LEGACY_ID_COLUMN)) return LEGACY_ID_COLUMN;
  return DEFAULT_ID_COLUMN;
}

export function readHoldings(): HoldingRow[] {
  ensureHoldingsFile();
  const raw = fs.readFileSync(HOLDINGS_FILE, "utf8");
  const lines = raw.split(/\r?\n/).filter((l) => l.trim() && !l.trim().startsWith("#"));
  if (lines.length === 0) return [];

  const header = parseCsvLine(lines[0]).map((h) => h.trim().toLowerCase());
  const idxScheme = header.indexOf("scheme");
  const idxCode = header.indexOf("scheme_code");
  const idxIsin = header.indexOf("isin");
  const idxName = header.indexOf("scheme_name");
  const idxUnits = header.indexOf("units");
  const idxInvested = header.indexOf("invested");
  const idxLabel = header.indexOf("label");

  if (idxUnits === -1) {
    throw new Error("holdings.csv must have a 'units' column.");
  }
  if (idxScheme === -1 && idxCode === -1 && idxIsin === -1 && idxName === -1) {
    throw new Error(
      "holdings.csv must have a 'scheme' column (or legacy 'scheme_code', 'isin', or 'scheme_name')."
    );
  }

  const rows = [];
  for (let i = 1; i < lines.length; i++) {
    const cols = parseCsvLine(lines[i]);
    const identifier = String(
      (idxScheme >= 0 ? cols[idxScheme] : "") ||
        (idxCode >= 0 ? cols[idxCode] : "") ||
        (idxIsin >= 0 ? cols[idxIsin] : "") ||
        (idxName >= 0 ? cols[idxName] : "") ||
        ""
    ).trim();
    if (!identifier) continue;

    const unitsRaw = String(cols[idxUnits] ?? "").replace(/,/g, "").trim();
    const investedRaw = idxInvested >= 0 ? String(cols[idxInvested] ?? "").replace(/,/g, "").trim() : "";
    const units = unitsRaw === "" ? Number.NaN : Number(unitsRaw);
    const invested = investedRaw === "" ? 0 : Number(investedRaw);
    const label = idxLabel >= 0 ? String(cols[idxLabel] ?? "").trim() : "";

    if (!Number.isFinite(units) || units < 0) {
      throw new Error(`Invalid units on row ${i + 1} for '${identifier}'`);
    }
    if (!Number.isFinite(invested) || invested < 0) {
      throw new Error(`Invalid invested amount on row ${i + 1} for '${identifier}'`);
    }
    rows.push({
      scheme: identifier,
      scheme_code: isNumericCode(identifier) ? identifier : null,
      units,
      invested,
      label,
    });
  }
  return rows;
}

export function writeHoldings(rows: HoldingRow[], idColumn: string | null = null): void {
  const colName = idColumn || detectHoldingsHeader();
  fs.mkdirSync(path.dirname(HOLDINGS_FILE), { recursive: true });
  const out = [`${colName},units,invested,label`];
  for (const r of rows) {
    const id = r.scheme_code || r.scheme || "";
    out.push(
      [
        escapeCsvField(id),
        escapeCsvField(r.units),
        escapeCsvField(r.invested),
        escapeCsvField(r.label || ""),
      ].join(",")
    );
  }
  fs.writeFileSync(HOLDINGS_FILE, out.join("\n") + "\n", { encoding: "utf8", mode: PRIVATE_FILE_MODE });
  chmodSafe(HOLDINGS_FILE, PRIVATE_FILE_MODE);
}

// ---------------------------------------------------------------------------
// AMFI NAVAll.txt Cache & Smart Scheme Resolver
// ---------------------------------------------------------------------------

export function parseAmfiText(text: string): AmfiScheme[] {
  const schemes = [];
  let currentCategory = "";
  let currentAmc = "";

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.includes(";")) {
      const parts = line.split(";");
      if (parts.length < 6) continue;
      const code = parts[0].trim();
      if (!isNumericCode(code)) continue;

      let schemeName, plan, option, navStr, navDate;
      if (parts.length >= 8) {
        schemeName = parts[3].trim();
        plan = parts[4].trim() || null;
        option = parts[5].trim() || null;
        navStr = parts[6].trim();
        navDate = parts[7].trim();
      } else {
        schemeName = parts[3].trim();
        plan = null;
        option = null;
        navStr = parts[4].trim();
        navDate = parts[5].trim();
      }

      const displayName = [schemeName, plan, option].filter(Boolean).join(" - ");
      const nav = Number.parseFloat(navStr);
      schemes.push({
        scheme_code: code,
        isin_growth: parts[1].trim() || null,
        isin_reinvest: parts[2].trim() || null,
        scheme_name: displayName,
        plan,
        option,
        nav: Number.isFinite(nav) ? nav : null,
        nav_date: navDate,
        amc: currentAmc || null,
        category: currentCategory || null,
      });
    } else if (/^Open Ended Schemes|^Close Ended Schemes|^Interval Fund Schemes/i.test(line)) {
      currentCategory = line;
    } else if (/Mutual Fund$/i.test(line)) {
      currentAmc = line;
    }
  }
  return schemes;
}

export async function getAmfiIndex(force = false): Promise<AmfiIndex> {
  if (!force && fs.existsSync(AMFI_CACHE_FILE)) {
    try {
      const cached = JSON.parse(fs.readFileSync(AMFI_CACHE_FILE, "utf8"));
      if (
        cached.version === 2 &&
        Date.now() - cached.fetched_at < AMFI_CACHE_TTL_MS &&
        Array.isArray(cached.schemes)
      ) {
        return cached;
      }
    } catch {
      // ignore corrupted cache and refetch
    }
  }

  let text;
  try {
    text = await fetchText(AMFI_URL, 30000);
  } catch (err) {
    if (fs.existsSync(AMFI_CACHE_FILE)) {
      const stale = JSON.parse(fs.readFileSync(AMFI_CACHE_FILE, "utf8"));
      if (stale.version === 2) return { ...stale, stale: true, error: err.message };
    }
    throw err;
  }

  const schemes = parseAmfiText(text);
  const payload = { version: 2, fetched_at: Date.now(), schemes };
  writePrivateFile(AMFI_CACHE_FILE, JSON.stringify(payload));
  return payload;
}

function loadResolvedCache() {
  try {
    if (fs.existsSync(RESOLVED_CACHE_FILE)) {
      return JSON.parse(fs.readFileSync(RESOLVED_CACHE_FILE, "utf8")) || {};
    }
  } catch {
    // ignore corrupt cache
  }
  return {};
}

function saveResolvedCache(cache) {
  try {
    writePrivateFile(RESOLVED_CACHE_FILE, JSON.stringify(cache, null, 2));
  } catch {
    // non-fatal
  }
}

function normalizeText(s) {
  return String(s ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

const STOP_WORDS = new Set(["fund", "plan", "option", "scheme", "the", "of", "and", "mf", "mutual"]);

function searchAmfiSchemes(amfi, rawQuery, limit = 15) {
  const q = String(rawQuery ?? "").trim();
  const upperQ = q.toUpperCase();
  const normQ = normalizeText(q);
  const tokens = normQ.split(/\s+/).filter(Boolean);
  const coreTokens = tokens.filter((t) => !STOP_WORDS.has(t));
  const useTokens = coreTokens.length > 0 ? coreTokens : tokens;

  const exactMatches = [];
  const tokenMatches = [];

  for (const s of amfi.schemes) {
    if (
      s.scheme_code === q ||
      (s.isin_growth && s.isin_growth.toUpperCase() === upperQ) ||
      (s.isin_reinvest && s.isin_reinvest.toUpperCase() === upperQ)
    ) {
      exactMatches.push(s);
      continue;
    }
    const hay = normalizeText(`${s.scheme_name} ${s.amc || ""} ${s.isin_growth || ""} ${s.isin_reinvest || ""}`);
    if (useTokens.every((t) => hay.includes(t))) {
      tokenMatches.push(s);
    }
  }

  const wantsDirect = tokens.includes("direct");
  const wantsRegular = tokens.includes("regular");
  const wantsGrowth = tokens.includes("growth");
  const wantsIdcw = tokens.includes("idcw") || tokens.includes("dividend");

  const scoreScheme = (x) => {
    const n = normalizeText(x.scheme_name);
    let pts = 0;
    if (wantsDirect && n.includes("direct")) pts += 5;
    if (wantsRegular && n.includes("regular")) pts += 5;
    if (wantsGrowth && n.includes("growth")) pts += 5;
    if (wantsIdcw && (n.includes("idcw") || n.includes("dividend"))) pts += 5;
    if (!wantsDirect && !wantsRegular && n.includes("direct")) pts += 1;
    if (!wantsGrowth && !wantsIdcw && n.includes("growth")) pts += 1;
    // Slight preference for shorter exact scheme names (avoids "bonus", "segregated", etc.)
    pts -= n.length * 0.01;
    if (n.includes("bonus") || n.includes("segregated")) pts -= 3;
    return pts;
  };

  tokenMatches.sort((a, b) => scoreScheme(b) - scoreScheme(a) || a.scheme_name.localeCompare(b.scheme_name));

  return {
    exactMatches,
    tokenMatches,
    ranked: [...exactMatches, ...tokenMatches].slice(0, limit),
    wantsPlan: wantsDirect || wantsRegular,
    wantsOption: wantsGrowth || wantsIdcw,
  };
}

/**
 * Resolves a numeric AMFI scheme_code, ISIN, or plain fund name against AMFI NAVAll.txt.
 */
export async function resolveSchemeIdentifier(
  identifier: string | null | undefined,
  amfiOverride: AmfiIndex | null = null
): Promise<ResolveResult> {
  const id = String(identifier ?? "").trim();
  if (!id) return { status: "error", query: id, error: "Empty scheme identifier" };

  if (isNumericCode(id)) {
    return { status: "resolved", scheme_code: id, matched_by: "scheme_code" };
  }

  const amfi = amfiOverride || (await getAmfiIndex(false));

  // Exact ISIN match — deterministic and zero ambiguity
  if (isIsin(id)) {
    const upper = id.toUpperCase();
    const match = amfi.schemes.find(
      (s) =>
        (s.isin_growth && s.isin_growth.toUpperCase() === upper) ||
        (s.isin_reinvest && s.isin_reinvest.toUpperCase() === upper)
    );
    if (match) {
      return {
        status: "resolved",
        scheme_code: match.scheme_code,
        scheme_name: match.scheme_name,
        isin: match.isin_growth || match.isin_reinvest,
        nav: match.nav,
        nav_date: toIsoDate(parseDate(match.nav_date)) || match.nav_date,
        matched_by: "isin",
      };
    }
    return {
      status: "not_found",
      query: id,
      error: `ISIN '${id}' not found in AMFI NAVAll.txt.`,
    };
  }

  const normKey = normalizeText(id);
  if (!normKey) {
    return {
      status: "not_found",
      query: id,
      error: `No AMFI scheme matched '${id}'. Try search_schemes with keywords or use the ISIN.`,
    };
  }
  const usePersistentCache = amfiOverride === null;
  const cache = usePersistentCache ? loadResolvedCache() : {};
  if (usePersistentCache && cache[normKey]?.scheme_code) {
    const cachedMatch = amfi.schemes.find((s) => s.scheme_code === cache[normKey].scheme_code);
    if (cachedMatch) {
      return {
        status: "resolved",
        scheme_code: cachedMatch.scheme_code,
        scheme_name: cachedMatch.scheme_name,
        isin: cachedMatch.isin_growth || cachedMatch.isin_reinvest,
        nav: cachedMatch.nav,
        nav_date: toIsoDate(parseDate(cachedMatch.nav_date)) || cachedMatch.nav_date,
        matched_by: "cache",
      };
    }
  }

  // Plain-name search
  const { ranked, tokenMatches, wantsPlan, wantsOption } = searchAmfiSchemes(amfi, id, 5);
  if (ranked.length === 0) {
    return {
      status: "not_found",
      query: id,
      error: `No AMFI scheme matched '${id}'. Try search_schemes with fewer keywords or use the ISIN.`,
    };
  }

  const candidates = ranked.map((s) => ({
    scheme_code: s.scheme_code,
    scheme_name: s.scheme_name,
    isin: s.isin_growth || s.isin_reinvest,
    nav: s.nav,
    nav_date: toIsoDate(parseDate(s.nav_date)) || s.nav_date,
  }));

  // Single unambiguous match, OR user specified both Plan & Option (e.g., Direct + Growth)
  const uniqueMatch = tokenMatches.length === 1;
  const distinctPlans = new Set(ranked.map((s) => normalizeText(s.plan || s.scheme_name).includes("direct") ? "direct" : "regular"));
  const distinctOptions = new Set(
    ranked.map((s) => (normalizeText(s.option || s.scheme_name).includes("idcw") ? "idcw" : "growth"))
  );
  const ambiguousPlan = !wantsPlan && distinctPlans.size > 1;
  const ambiguousOption = !wantsOption && distinctOptions.size > 1;

  if (uniqueMatch || (!ambiguousPlan && !ambiguousOption && ranked.length === 1) || (wantsPlan && wantsOption)) {
    const pick = ranked[0];
    if (usePersistentCache && normKey) {
      cache[normKey] = { scheme_code: pick.scheme_code, scheme_name: pick.scheme_name, resolved_at: new Date().toISOString() };
      saveResolvedCache(cache);
    }
    return {
      status: "resolved",
      scheme_code: pick.scheme_code,
      scheme_name: pick.scheme_name,
      isin: pick.isin_growth || pick.isin_reinvest,
      nav: pick.nav,
      nav_date: toIsoDate(parseDate(pick.nav_date)) || pick.nav_date,
      matched_by: "name",
    };
  }

  return {
    status: "ambiguous",
    query: id,
    error: `Multiple AMFI schemes matched '${id}'. Specify Direct/Regular and Growth/IDCW (or use ISIN / scheme_code).`,
    candidates,
  };
}

// ---------------------------------------------------------------------------
// mfapi.in Client (previous NAV & history) with memory + disk cache
// ---------------------------------------------------------------------------

function mfApiDiskFile(schemeCode) {
  const key = String(schemeCode ?? "").trim();
  if (!isNumericCode(key)) {
    throw new Error(`Invalid AMFI scheme code: ${key}`);
  }
  return path.join(DATA_DIR, `mfapi_${key}.json`);
}

async function getMfApiData(schemeCode, force = false) {
  const key = String(schemeCode ?? "").trim();
  if (!isNumericCode(key)) {
    throw new Error(`Invalid AMFI scheme code: ${key}`);
  }
  const cached = mfApiMemCache.get(key);
  if (!force && cached && Date.now() - cached.fetched_at < MFAPI_CACHE_TTL_MS) {
    return cached.data;
  }

  const diskFile = mfApiDiskFile(key);
  if (!force && fs.existsSync(diskFile)) {
    try {
      const diskCached = JSON.parse(fs.readFileSync(diskFile, "utf8"));
      if (Date.now() - diskCached.fetched_at < MFAPI_CACHE_TTL_MS && diskCached.data?.data?.length) {
        mfApiMemCache.set(key, diskCached);
        return diskCached.data;
      }
    } catch {
      // ignore corrupted disk cache
    }
  }

  let data;
  try {
    data = await fetchJson(`${MFAPI_BASE}/${encodeURIComponent(key)}`);
  } catch (err) {
    if (fs.existsSync(diskFile)) {
      try {
        const stale = JSON.parse(fs.readFileSync(diskFile, "utf8"));
        if (stale.data?.data?.length) return stale.data;
      } catch {
        // ignore
      }
    }
    throw err;
  }

  if (!data || !Array.isArray(data.data) || data.data.length === 0) {
    throw new Error(`No NAV data found on mfapi.in for scheme code ${key}`);
  }
  const entry = { fetched_at: Date.now(), data };
  mfApiMemCache.set(key, entry);
  try {
    writePrivateFile(diskFile, JSON.stringify(entry));
  } catch {
    // non-fatal
  }
  return data;
}

function getLatestAndPrevNav(mfApiData) {
  const rows = mfApiData.data;
  const latest = rows[0];
  const prev = rows.length > 1 ? rows[1] : null;
  const nav = Number.parseFloat(latest.nav);
  const prevNav = prev ? Number.parseFloat(prev.nav) : null;
  return {
    scheme_name: mfApiData.meta?.scheme_name || null,
    fund_house: mfApiData.meta?.fund_house || null,
    scheme_category: mfApiData.meta?.scheme_category || null,
    isin_growth: mfApiData.meta?.isin_growth || null,
    nav: Number.isFinite(nav) ? nav : null,
    nav_date: toIsoDate(parseDate(latest.date)) || latest.date,
    prev_nav: Number.isFinite(prevNav) ? prevNav : null,
    prev_nav_date: prev ? toIsoDate(parseDate(prev.date)) || prev.date : null,
  };
}

// ---------------------------------------------------------------------------
// Classification Helpers (Plan / Asset Class)
// ---------------------------------------------------------------------------

function detectPlan(schemeName) {
  const n = String(schemeName || "").toLowerCase();
  if (n.includes("direct")) return PLAN.DIRECT;
  if (n.includes("regular")) return PLAN.REGULAR;
  return PLAN.UNKNOWN;
}

function detectAssetClass(category, schemeName) {
  const s = `${category || ""} ${schemeName || ""}`.toLowerCase();
  if (s.includes("arbitrage")) return ASSET_CLASS.ARBITRAGE;
  if (s.includes("equity") || s.includes("elss") || s.includes("cap") || s.includes("nifty") || s.includes("sensex")) {
    return ASSET_CLASS.EQUITY;
  }
  if (s.includes("debt") || s.includes("liquid") || s.includes("gilt") || s.includes("bond") || s.includes("overnight")) {
    return ASSET_CLASS.DEBT;
  }
  if (s.includes("hybrid") || s.includes("balanced") || s.includes("multi asset")) {
    return ASSET_CLASS.HYBRID;
  }
  return ASSET_CLASS.OTHER;
}

export function buildBreakdown(rows: PortfolioBreakdownRow[], totalCurrent: number): {
  by_plan: Record<string, BreakdownEntry>;
  by_asset_class: Record<string, BreakdownEntry>;
  by_amc: Record<string, BreakdownEntry>;
} {
  const byPlan = {};
  const byAsset = {};
  const byAmc = {};

  const add = (bucket, key, val) => {
    if (!bucket[key]) bucket[key] = { value: 0, count: 0, pct: 0 };
    bucket[key].value += val;
    bucket[key].count += 1;
  };

  for (const r of rows) {
    if (r.current_value === undefined || r.current_value === null) continue;
    add(byPlan, r.plan || "Unknown", r.current_value);
    add(byAsset, r.asset_class || "Other", r.current_value);
    add(byAmc, r.fund_house || "Unknown", r.current_value);
  }

  const finalize = (bucket) => {
    const out = {};
    const entries = Object.entries(bucket).sort((a, b) => b[1].value - a[1].value);
    for (const [k, v] of entries) {
      out[k] = {
        value: round(v.value),
        pct: totalCurrent > 0 ? round((v.value / totalCurrent) * 100, 2) : 0,
        count: v.count,
      };
    }
    return out;
  };

  return {
    by_plan: finalize(byPlan),
    by_asset_class: finalize(byAsset),
    by_amc: finalize(byAmc),
  };
}

// ---------------------------------------------------------------------------
// Tool Implementations
// ---------------------------------------------------------------------------

async function toolSearchSchemes({ query, limit = 15, refresh = false }) {
  const q = String(query ?? "").trim();
  if (!q) throw new Error("Provide a non-empty search query (scheme name, AMC, ISIN, or code).");
  const maxResults = Math.min(Math.max(Number(limit) || 15, 1), 50);

  const amfi = await getAmfiIndex(Boolean(refresh));
  const { exactMatches, tokenMatches, ranked } = searchAmfiSchemes(amfi, q, maxResults);

  return {
    query: q,
    total_matches: exactMatches.length + tokenMatches.length,
    returned: ranked.length,
    cache_fetched_at: new Date(amfi.fetched_at).toISOString(),
    results: ranked.map((s) => ({
      scheme_code: s.scheme_code,
      scheme_name: s.scheme_name,
      isin: s.isin_growth || s.isin_reinvest,
      nav: s.nav,
      nav_date: toIsoDate(parseDate(s.nav_date)) || s.nav_date,
      amc: s.amc,
    })),
  };
}

function mergeNewerAmfiNav(info, amfiMatch) {
  if (!amfiMatch || amfiMatch.nav === null || !Number.isFinite(amfiMatch.nav)) {
    return { info, usedAmfi: false };
  }
  const amfiDate = parseDate(amfiMatch.nav_date);
  const mfapiDate = parseDate(info.nav_date);
  if (!amfiDate || (mfapiDate && amfiDate.getTime() <= mfapiDate.getTime())) {
    return { info, usedAmfi: false };
  }
  return {
    info: {
      ...info,
      nav: amfiMatch.nav,
      nav_date: toIsoDate(amfiDate) || amfiMatch.nav_date,
      prev_nav: null,
      prev_nav_date: null,
    },
    usedAmfi: true,
  };
}

async function toolGetNav({ scheme_code, scheme, refresh = false }) {
  const input = String(scheme ?? scheme_code ?? "").trim();
  if (!input) throw new Error("Provide scheme_code, ISIN, or fund name.");
  const resolved = await resolveSchemeIdentifier(input);
  if (resolved.status !== "resolved") {
    return resolved;
  }

  const data = await getMfApiData(resolved.scheme_code, Boolean(refresh));
  const amfi = await getAmfiIndex(Boolean(refresh)).catch(() => null);
  const amfiMatch = amfi?.schemes.find((s) => s.scheme_code === resolved.scheme_code) || null;
  const { info, usedAmfi } = mergeNewerAmfiNav(getLatestAndPrevNav(data), amfiMatch);
  const change = info.nav !== null && info.prev_nav !== null ? info.nav - info.prev_nav : null;
  const changePct = change !== null && info.prev_nav ? (change / info.prev_nav) * 100 : null;

  return {
    scheme_code: resolved.scheme_code,
    ...info,
    source: usedAmfi ? "amfi_newer" : "mfapi",
    day_change: round(change, 4),
    day_change_pct: round(changePct, 2),
  };
}

function parseNavSeries(mfApiData) {
  return mfApiData.data
    .map((pt) => {
      const d = parseDate(pt.date);
      return {
        date: d,
        iso: toIsoDate(d) || pt.date,
        nav: Number.parseFloat(pt.nav),
      };
    })
    .filter((pt) => pt.date && Number.isFinite(pt.nav))
    .sort((a, b) => b.date.getTime() - a.date.getTime());
}

function shiftDateMonths(baseDate, months) {
  const d = new Date(baseDate.getTime());
  d.setUTCMonth(d.getUTCMonth() - months);
  return d;
}

function computeTrailingReturns(series) {
  if (series.length === 0) return null;
  const latest = series[0];
  const calcReturn = (targetDate) => {
    const match = series.find((pt) => pt.date.getTime() <= targetDate.getTime());
    if (!match || !match.nav) return null;
    const absPct = ((latest.nav - match.nav) / match.nav) * 100;
    const years = daysBetween(match.date, latest.date) / 365.25;
    const cagrPct = years >= 0.99 ? (Math.pow(latest.nav / match.nav, 1 / years) - 1) * 100 : null;
    return {
      from_date: match.iso,
      from_nav: round(match.nav, 4),
      abs_return_pct: round(absPct, 2),
      cagr_pct: round(cagrPct, 2),
    };
  };

  return {
    "1m": calcReturn(shiftDateMonths(latest.date, 1)),
    "3m": calcReturn(shiftDateMonths(latest.date, 3)),
    "6m": calcReturn(shiftDateMonths(latest.date, 6)),
    "1y": calcReturn(shiftDateMonths(latest.date, 12)),
    "3y": calcReturn(shiftDateMonths(latest.date, 36)),
    "5y": calcReturn(shiftDateMonths(latest.date, 60)),
    since_inception: calcReturn(series[series.length - 1].date),
  };
}

async function toolGetPortfolio({ sort_by = "current_value", refresh = false } = {}) {
  const holdings = readHoldings();
  if (holdings.length === 0) {
    return {
      holdings_file: path.basename(HOLDINGS_FILE),
      message:
        "holdings.csv has no positions yet. Run `npm run ui` or `npm run import-cas -- <pdf>` locally to import a CAS PDF, or use upsert_holding (accepts name/ISIN/code).",
      holdings: [],
      totals: {
        invested: 0,
        invested_valued: 0,
        current_value: 0,
        pnl: 0,
        pnl_pct: 0,
        day_change: 0,
        day_change_pct: 0,
      },
      warnings: [],
    };
  }

  // Load AMFI index once (for unresolved rows + preferring fresher AMFI NAVs when mfapi.in lags)
  const amfiIndex = await getAmfiIndex(Boolean(refresh)).catch(() => null);
  const amfiByCode = new Map();
  if (amfiIndex) {
    for (const s of amfiIndex.schemes) amfiByCode.set(s.scheme_code, s);
  }

  const warnings = [];
  const resolvedRows = [];

  for (const h of holdings) {
    if (h.scheme_code) {
      resolvedRows.push({ h, scheme_code: h.scheme_code, resolveError: null });
      continue;
    }
    const r = await resolveSchemeIdentifier(h.scheme, amfiIndex);
    if (r.status === "resolved") {
      resolvedRows.push({ h, scheme_code: r.scheme_code, resolveError: null });
    } else {
      resolvedRows.push({ h, scheme_code: null, resolveError: r });
    }
  }

  const fetched = await mapWithConcurrency(resolvedRows, MFAPI_CONCURRENCY, async ({ h, scheme_code, resolveError }) => {
    if (!scheme_code) {
      return { h, info: null, trailing: null, source: null, error: resolveError?.error || "Unresolved scheme", resolveError };
    }
    const amfiMatch = amfiByCode.get(scheme_code) || null;
    try {
      const data = await getMfApiData(scheme_code, Boolean(refresh));
      const trailing = computeTrailingReturns(parseNavSeries(data));
      const { info, usedAmfi } = mergeNewerAmfiNav(getLatestAndPrevNav(data), amfiMatch);
      return { h, scheme_code, info, trailing, source: usedAmfi ? "amfi_newer" : "mfapi", error: null };
    } catch (err) {
      if (amfiMatch && amfiMatch.nav !== null) {
        return {
          h,
          scheme_code,
          info: {
            scheme_name: amfiMatch.scheme_name,
            fund_house: amfiMatch.amc,
            scheme_category: amfiMatch.category,
            isin_growth: amfiMatch.isin_growth,
            nav: amfiMatch.nav,
            nav_date: toIsoDate(parseDate(amfiMatch.nav_date)) || amfiMatch.nav_date,
            prev_nav: null,
            prev_nav_date: null,
          },
          trailing: null,
          source: "amfi_fallback",
          error: null,
          fallbackReason: err.message,
        };
      }
      return { h, scheme_code, info: null, trailing: null, source: null, error: err.message };
    }
  });

  const navDates = fetched
    .map((x) => parseDate(x.info?.nav_date))
    .filter(Boolean)
    .sort((a, b) => b.getTime() - a.getTime());
  const latestPortfolioDate = navDates[0] || null;
  const today = new Date();

  let totalInvestedAll = 0;
  let totalInvestedValued = 0;
  let totalCurrent = 0;
  let totalPrev = 0;
  let hasMissing = false;
  let amfiNewerCount = 0;
  const rows = [];

  for (const { h, scheme_code, info, trailing, source, error, fallbackReason, resolveError } of fetched) {
    totalInvestedAll += h.invested;
    if (error || !info || info.nav === null) {
      hasMissing = true;
      warnings.push(
        `Could not value '${h.label || h.scheme}': ${error || "missing NAV"}`
      );
      rows.push({
        scheme: h.scheme,
        scheme_code: scheme_code || null,
        name: h.label || h.scheme,
        units: h.units,
        invested: round(h.invested),
        error: error || "NAV unavailable",
        ...(resolveError?.candidates ? { candidates: resolveError.candidates } : {}),
      });
      continue;
    }

    if (source === "amfi_fallback") {
      warnings.push(
        `${h.label || info.scheme_name} (${scheme_code}): used AMFI fallback (day change unavailable; mfapi error: ${fallbackReason}).`
      );
    } else if (source === "amfi_newer") {
      amfiNewerCount++;
    }

    const currentValue = h.units * info.nav;
    const prevValue = info.prev_nav !== null ? h.units * info.prev_nav : currentValue;
    const dayChange = info.prev_nav !== null ? currentValue - prevValue : null;
    const dayChangePct = info.prev_nav ? ((info.nav - info.prev_nav) / info.prev_nav) * 100 : null;
    const pnl = h.invested > 0 ? currentValue - h.invested : null;
    const pnlPct = h.invested > 0 ? ((currentValue - h.invested) / h.invested) * 100 : null;
    const avgCost = h.units > 0 && h.invested > 0 ? h.invested / h.units : null;

    totalInvestedValued += h.invested;
    totalCurrent += currentValue;
    totalPrev += prevValue;

    const d = parseDate(info.nav_date);
    if (d) {
      const ageDays = daysBetween(d, today);
      if (ageDays > 5) {
        warnings.push(`${h.label || info.scheme_name} (${scheme_code}) NAV is from ${info.nav_date} (${ageDays} days old).`);
      } else if (latestPortfolioDate && daysBetween(d, latestPortfolioDate) > 1) {
        warnings.push(
          `${h.label || info.scheme_name} (${scheme_code}) NAV (${info.nav_date}) lags latest portfolio date (${toIsoDate(latestPortfolioDate)}).`
        );
      }
    }

    rows.push({
      scheme_code,
      name: h.label || info.scheme_name,
      scheme_name: info.scheme_name,
      fund_house: info.fund_house,
      category: info.scheme_category,
      plan: detectPlan(info.scheme_name),
      asset_class: detectAssetClass(info.scheme_category, info.scheme_name),
      units: round(h.units, 4),
      avg_cost: round(avgCost, 4),
      nav: round(info.nav, 4),
      prev_nav: round(info.prev_nav, 4),
      nav_date: info.nav_date,
      invested: round(h.invested),
      current_value: round(currentValue),
      day_change: round(dayChange),
      day_change_pct: round(dayChangePct),
      pnl: round(pnl),
      pnl_pct: round(pnlPct),
      cagr_1y: trailing?.["1y"]?.cagr_pct ?? null,
      cagr_3y: trailing?.["3y"]?.cagr_pct ?? null,
      cagr_5y: trailing?.["5y"]?.cagr_pct ?? null,
      weight_pct: null,
    });
  }

  if (amfiNewerCount > 0) {
    warnings.push(
      `Used fresher AMFI NAV for ${amfiNewerCount} holding(s) because mfapi.in was lagging (1D change unavailable for those rows).`
    );
  }

  for (const r of rows) {
    if (r.current_value !== undefined && totalCurrent > 0) {
      r.weight_pct = round((r.current_value / totalCurrent) * 100, 2);
    }
  }

  const sortKeys = {
    current_value: (a, b) => (b.current_value ?? -Infinity) - (a.current_value ?? -Infinity),
    pnl: (a, b) => (b.pnl ?? -Infinity) - (a.pnl ?? -Infinity),
    pnl_pct: (a, b) => (b.pnl_pct ?? -Infinity) - (a.pnl_pct ?? -Infinity),
    day_change: (a, b) => (b.day_change ?? -Infinity) - (a.day_change ?? -Infinity),
    day_change_pct: (a, b) => (b.day_change_pct ?? -Infinity) - (a.day_change_pct ?? -Infinity),
    invested: (a, b) => (b.invested ?? -Infinity) - (a.invested ?? -Infinity),
    name: (a, b) => String(a.name).localeCompare(String(b.name)),
  };
  rows.sort(sortKeys[sort_by] || sortKeys.current_value);

  const totalDayChange = totalCurrent - totalPrev;
  const totalDayChangePct = totalPrev > 0 ? (totalDayChange / totalPrev) * 100 : null;
  const totalPnl = totalInvestedValued > 0 ? totalCurrent - totalInvestedValued : null;
  const totalPnlPct = totalInvestedValued > 0 ? ((totalCurrent - totalInvestedValued) / totalInvestedValued) * 100 : null;

  return {
    holdings_file: path.basename(HOLDINGS_FILE),
    latest_nav_date: toIsoDate(latestPortfolioDate),
    count: rows.length,
    partial: hasMissing,
    totals: {
      invested: round(totalInvestedAll),
      invested_valued: round(totalInvestedValued),
      current_value: round(totalCurrent),
      pnl: round(totalPnl),
      pnl_pct: round(totalPnlPct),
      day_change: round(totalDayChange),
      day_change_pct: round(totalDayChangePct),
    },
    summary: buildBreakdown(rows, totalCurrent),
    holdings: rows,
    warnings,
  };
}

async function toolGetNavHistory({ scheme_code, scheme, period = "1y", refresh = false }) {
  const input = String(scheme ?? scheme_code ?? "").trim();
  if (!input) throw new Error("Provide scheme_code, ISIN, or fund name.");
  const resolved = await resolveSchemeIdentifier(input);
  if (resolved.status !== "resolved") return resolved;
  const code = resolved.scheme_code;

  const data = await getMfApiData(code, Boolean(refresh));
  const series = parseNavSeries(data);

  if (series.length === 0) throw new Error(`No valid NAV history for ${code}`);

  const latest = series[0];
  const trailing_returns = computeTrailingReturns(series);

  const periodMonths = { "1m": 1, "3m": 3, "6m": 6, "1y": 12, "3y": 36, "5y": 60 };
  const pKey = String(period || "1y").toLowerCase();
  const filtered =
    pKey === "all"
      ? series
      : series.filter((pt) => pt.date.getTime() >= shiftDateMonths(latest.date, periodMonths[pKey] || 12).getTime());

  const asc = [...filtered].reverse();
  const maxPoints = 30;
  let sampled = asc;
  if (asc.length > maxPoints) {
    sampled = [];
    for (let i = 0; i < maxPoints; i++) {
      const idx = Math.round((i * (asc.length - 1)) / (maxPoints - 1));
      sampled.push(asc[idx]);
    }
  }

  return {
    scheme_code: code,
    scheme_name: data.meta?.scheme_name || null,
    fund_house: data.meta?.fund_house || null,
    latest_nav: round(latest.nav, 4),
    latest_date: latest.iso,
    period: pKey,
    trailing_returns,
    points: sampled.map((pt) => ({ date: pt.iso, nav: round(pt.nav, 4) })),
  };
}

async function toolUpsertHolding({ scheme_code, scheme, units, invested = 0, label = "" }) {
  const input = String(scheme ?? scheme_code ?? "").trim();
  if (!input) throw new Error("Provide 'scheme' (AMFI scheme_code, ISIN, or fund name).");
  const u = Number(units);
  const inv = Number(invested ?? 0);
  if (!Number.isFinite(u) || u < 0) throw new Error("units must be a non-negative number.");
  if (!Number.isFinite(inv) || inv < 0) throw new Error("invested must be a non-negative number.");

  let code = isNumericCode(input) ? input : null;
  let resolvedName = null;
  if (!code) {
    const r = await resolveSchemeIdentifier(input);
    if (r.status !== "resolved") return r;
    code = r.scheme_code;
    resolvedName = r.scheme_name;
  }

  let finalLabel = String(label ?? "").trim() || resolvedName || "";
  if (!finalLabel) {
    try {
      const info = getLatestAndPrevNav(await getMfApiData(code));
      resolvedName = info.scheme_name;
      if (resolvedName) finalLabel = resolvedName;
    } catch {
      // Allow saving offline if lookup temporarily fails
    }
  }

  const rows = readHoldings();
  const idx = rows.findIndex((r) => r.scheme_code === code || r.scheme === code || normalizeText(r.scheme) === normalizeText(input));
  const record = {
    scheme: code,
    scheme_code: code,
    units: round(u, 4),
    invested: round(inv, 2),
    label: finalLabel,
  };
  const action = idx >= 0 ? "updated" : "added";
  if (idx >= 0) rows[idx] = record;
  else rows.push(record);

  writeHoldings(rows);
  return {
    action,
    holdings_file: path.basename(HOLDINGS_FILE),
    holding: record,
    resolved_scheme_name: resolvedName,
    total_holdings: rows.length,
  };
}

async function toolRemoveHolding({ scheme_code, scheme }) {
  const target = String(scheme ?? scheme_code ?? "").trim();
  if (!target) throw new Error("Provide scheme_code or scheme identifier to remove.");
  const rows = readHoldings();
  const next = rows.filter(
    (r) =>
      r.scheme_code !== target &&
      r.scheme !== target &&
      normalizeText(r.scheme) !== normalizeText(target)
  );
  if (next.length === rows.length) {
    return { removed: false, message: `'${target}' not found in holdings.csv.` };
  }
  writeHoldings(next);
  return {
    removed: true,
    scheme: target,
    holdings_file: path.basename(HOLDINGS_FILE),
    total_holdings: next.length,
  };
}

// ---------------------------------------------------------------------------
// MCP Tool Definitions & Dispatch
// (Note: CAS PDF parsing is intentionally NOT exposed as an MCP tool so PDF
// passwords and raw statement PII can never pass through an LLM context.)
// ---------------------------------------------------------------------------

const TOOLS = [
  {
    name: "search_schemes",
    description:
      "Search Indian mutual fund schemes in AMFI's daily NAVAll.txt by name, AMC, ISIN, or scheme code.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search keywords (e.g. 'parag parikh flexi direct growth'), ISIN, or code" },
        limit: { type: "integer", description: "Max results (default 15, max 50)" },
        refresh: { type: "boolean", description: "Force refresh AMFI cache" },
      },
      required: ["query"],
    },
  },
  {
    name: "get_nav",
    description: "Get the latest and previous business day NAV, date, and day change for a scheme code, ISIN, or name.",
    inputSchema: {
      type: "object",
      properties: {
        scheme: { type: "string", description: "AMFI scheme_code, ISIN (e.g. INF879O01027), or full fund name" },
        scheme_code: { type: "string", description: "Legacy alias for scheme" },
        refresh: { type: "boolean", description: "Bypass 6-hour cache" },
      },
    },
  },
  {
    name: "get_portfolio",
    description:
      "Read holdings.csv (accepts scheme_code, ISIN, or name), fetch latest & previous NAVs, and return totals, P&L, day's change, Direct/Regular split, asset class & AMC breakdown, and stale-NAV warnings.",
    inputSchema: {
      type: "object",
      properties: {
        sort_by: {
          type: "string",
          enum: ["current_value", "pnl", "pnl_pct", "day_change", "day_change_pct", "invested", "name"],
          description: "Sort order for holdings (default: current_value)",
        },
        refresh: { type: "boolean", description: "Bypass 6-hour cache" },
      },
    },
  },
  {
    name: "get_nav_history",
    description: "Fetch trailing returns (1m, 3m, 6m, 1y, 3y, 5y, since inception) and sampled historical NAV points from mfapi.in.",
    inputSchema: {
      type: "object",
      properties: {
        scheme: { type: "string", description: "AMFI scheme_code, ISIN, or full fund name" },
        scheme_code: { type: "string", description: "Legacy alias for scheme" },
        period: {
          type: "string",
          enum: ["1m", "3m", "6m", "1y", "3y", "5y", "all"],
          description: "History range for sampled points (default: 1y)",
        },
        refresh: { type: "boolean", description: "Bypass 6-hour cache" },
      },
    },
  },
  {
    name: "upsert_holding",
    description:
      "Add or update a mutual fund position in holdings.csv. Accepts AMFI scheme_code, ISIN, OR plain fund name (auto-resolved via AMFI).",
    inputSchema: {
      type: "object",
      properties: {
        scheme: { type: "string", description: "AMFI scheme_code, ISIN (INF...), or fund name (include Direct/Regular & Growth/IDCW)" },
        scheme_code: { type: "string", description: "Legacy alias for scheme" },
        units: { type: "number", description: "Total current units held" },
        invested: { type: "number", description: "Total invested amount in INR (optional, default 0)" },
        label: { type: "string", description: "Optional friendly name (auto-filled from AMFI if omitted)" },
      },
      required: ["units"],
    },
  },
  {
    name: "remove_holding",
    description: "Remove a mutual fund position from holdings.csv by scheme_code or scheme identifier.",
    inputSchema: {
      type: "object",
      properties: {
        scheme: { type: "string", description: "AMFI scheme_code, ISIN, or scheme string to remove" },
        scheme_code: { type: "string", description: "Legacy alias for scheme" },
      },
    },
  },
];

const HANDLERS = {
  search_schemes: toolSearchSchemes,
  get_nav: toolGetNav,
  get_portfolio: toolGetPortfolio,
  get_nav_history: toolGetNavHistory,
  upsert_holding: toolUpsertHolding,
  remove_holding: toolRemoveHolding,
};

// ---------------------------------------------------------------------------
// CLI Mode: --check (validate & resolve holdings.csv)
// ---------------------------------------------------------------------------

async function runCheckCli() {
  const holdings = readHoldings();
  console.log(`Holdings file: ${HOLDINGS_FILE}`);
  if (holdings.length === 0) {
    console.log("No holdings found yet. Add rows to holdings.csv or run `npm run ui`.");
    return;
  }

  const amfi = await getAmfiIndex(false);
  let issues = 0;

  for (const h of holdings) {
    const res = await resolveSchemeIdentifier(h.scheme, amfi);
    if (res.status === "resolved") {
      const match = amfi.schemes.find((s) => s.scheme_code === res.scheme_code);
      const navStr = match?.nav !== null && match?.nav !== undefined ? `NAV ${match.nav} (${match.nav_date})` : "NAV n/a";
      console.log(`✓ [${res.scheme_code}] ${h.label || match?.scheme_name || h.scheme} — ${h.units} units | ${navStr} (via ${res.matched_by})`);
    } else {
      issues++;
      console.log(`✗ '${h.scheme}' — ${res.error}`);
      if (res.candidates?.length) {
        for (const c of res.candidates) {
          console.log(`    ? ${c.scheme_code} | ${c.isin || "-"} | ${c.scheme_name} (NAV ${c.nav})`);
        }
      }
    }
  }

  console.log(`\nChecked ${holdings.length} row(s): ${issues === 0 ? "all resolved cleanly." : `${issues} issue(s) need attention.`}`);
  if (issues > 0) process.exitCode = 1;
}

// ---------------------------------------------------------------------------
// JSON-RPC 2.0 over stdio (MCP Server Mode)
// ---------------------------------------------------------------------------

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

function sendResult(id, result) {
  send({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message) {
  send({ jsonrpc: "2.0", id, error: { code, message } });
}

async function handleMessage(msg) {
  if (!msg || typeof msg !== "object") return;
  const { id, method, params } = msg;
  if (id === undefined || id === null) return;

  try {
    if (method === "initialize") {
      const requested = params?.protocolVersion;
      const protocolVersion = SUPPORTED_PROTOCOLS.includes(requested)
        ? requested
        : SUPPORTED_PROTOCOLS[0];
      sendResult(id, {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION },
      });
      return;
    }

    if (method === "ping") {
      sendResult(id, {});
      return;
    }

    if (method === "tools/list") {
      sendResult(id, { tools: TOOLS });
      return;
    }

    if (method === "tools/call") {
      const name = params?.name;
      const args = params?.arguments || {};
      const handler = HANDLERS[name];
      if (!handler) {
        sendError(id, JSONRPC_ERROR.METHOD_NOT_FOUND, `Unknown tool: ${name}`);
        return;
      }
      try {
        const result = await handler(args);
        sendResult(id, {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        });
      } catch (toolErr) {
        sendResult(id, {
          content: [{ type: "text", text: `Error: ${toolErr.message}` }],
          isError: true,
        });
      }
      return;
    }

    sendError(id, JSONRPC_ERROR.METHOD_NOT_FOUND, `Method not found: ${method}`);
  } catch (err) {
    sendError(id, JSONRPC_ERROR.INTERNAL, err.message || "Internal error");
  }
}

function startMcpServer() {
  let messageQueue = Promise.resolve();
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      sendError(null, JSONRPC_ERROR.PARSE, "Parse error");
      return;
    }
    messageQueue = messageQueue.then(() => handleMessage(msg)).catch((err) => {
      sendError(msg?.id ?? null, JSONRPC_ERROR.INTERNAL, err?.message || "Internal error");
    });
  });
}

// Entrypoint (only when executed directly, not when imported by scripts/ui.mts)
function isDirectExecution() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(__filename);
  } catch {
    return path.resolve(process.argv[1]) === __filename;
  }
}

if (isDirectExecution()) {
  const cliArgs = process.argv.slice(2);
  if (cliArgs.includes(CLI_FLAGS.CHECK)) {
    runCheckCli().catch((err) => {
      console.error(`Error: ${err.message}`);
      process.exit(1);
    });
  } else if (cliArgs.includes(CLI_FLAGS.UI)) {
    console.error("The local UI now lives in scripts/ui.mts. Run `npm run ui` or `node scripts/ui.mts`.");
    process.exit(1);
  } else {
    startMcpServer();
  }
}
