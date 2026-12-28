# mf-tracker-mcp

A lightweight, **zero-dependency** local [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) server for tracking Indian mutual fund portfolios directly in Antigravity, Claude Desktop, or Cursor.

* **No API keys or broker logins required** — reads public daily NAVs from AMFI (`NAVAll.txt`) and historical NAVs from [`mfapi.in`](https://www.mfapi.in/).
* **100% private & local** — your holdings, units, invested amounts, and CAS PDFs stay on your machine.
* **No `scheme_code` lookup headaches** — use a **local drag-and-drop CAS PDF uploader**, drop a **CAS screenshot into chat**, or write plain **fund names / ISINs** in `holdings.csv`.

---

## Requirements
* **Node.js 22.18+** (uses built-in `fetch` and native `.mts` TypeScript type-stripping; zero `npm install` needed).
* *(Optional, only for CAS PDF parsing)* **Python 3.10+** with [`casparser`](https://pypi.org/project/casparser/) **>= 1.0** inside a `.venv`:

  > **Why Python 3.10+?** On macOS, the built-in `/usr/bin/python3` is **3.9.6** (and `pip` is not on `PATH`). Running `pip install casparser` fails with `command not found`, and `python3 -m pip install casparser` on Python 3.9 installs an **older `casparser 0.7.4`**, which fails on newer CAS PDFs with `CASParseError: Unable to parse investor data`.

  **macOS (recommended, via Homebrew):**
  ```bash
  brew install python@3.12
  /opt/homebrew/bin/python3.12 -m venv .venv   # Intel Mac: /usr/local/bin/python3.12
  .venv/bin/python3 -m pip install -U casparser
  ```

  **Linux / Windows (with Python 3.10+):**
  ```bash
  python3 -m venv .venv                      # Windows: py -3 -m venv .venv
  .venv/bin/python3 -m pip install -U casparser   # Windows: .venv\Scripts\python -m pip install -U casparser
  ```

  `npm run ui` automatically detects `.venv` in the repo — no extra env vars needed.

---

## Quick Start

### 1. Clone the repo
```bash
git clone https://github.com/snigdhob/mf-tracker-mcp.git
cd mf-tracker-mcp
```

### 2. Populate `holdings.csv` (pick whichever is easiest)

#### Option A — Local Drag-and-Drop CAS PDF Uploader *(recommended)*
Requires Python 3.10+ with `casparser` (see **Requirements** above; `.venv` is auto-detected).
```bash
npm run ui
```
Opens `http://127.0.0.1:4321` automatically in your browser (pass `npm run ui -- --no-open` to skip auto-open). Drop your **MFCentral / CAMS / KFintech** or **NSDL / CDSL combined eCAS PDF**, enter the password, preview the parsed holdings, and click **Save to holdings.csv**.
* Lives separately in `scripts/ui.mts` so `server.mts` contains zero HTTP server, file-upload, or subprocess code.
* Strictly bound to `127.0.0.1` (localhost only) with `Host`, `Origin`, and per-run CSRF token checks, and shuts down automatically after saving by default.
* **Mutual funds only:** automatically excludes stocks, bonds, NPS, and ETFs (while preserving Gold/Silver/Nasdaq **ETF Fund of Funds**).
* Strips PAN, email, phone, DP ID, client ID, UCC, owner names, and folio numbers.
* Aggregates duplicate folios / demat accounts sharing the same fund.
* Backs up any existing non-empty `holdings.csv` to `holdings.csv.bak` (`0o600`) before replacing it.
* Deletes the temporary PDF copy immediately after parsing (and on exit/Ctrl+C); password is never stored.
* *Want zero browser and zero `/tmp` copy? Use Option B (`npm run import-cas`) instead.*

#### Option B — Terminal CAS Importer *(strictest / no browser)*
```bash
# If you installed casparser in .venv:
.venv/bin/python3 scripts/import_cas.py ~/Downloads/cas_statement.pdf --dry-run   # preview
.venv/bin/python3 scripts/import_cas.py ~/Downloads/cas_statement.pdf             # save

# Or if Python 3.10+ with casparser is your default python3:
npm run import-cas -- ~/Downloads/cas_statement.pdf --dry-run
npm run import-cas -- ~/Downloads/cas_statement.pdf
```
Reads the PDF directly in place (no browser, no `/tmp` copy) and prompts for the password via hidden terminal input (`getpass`) so it never touches shell history or any AI chat. Creates `holdings.csv.bak` (`0o600`) before overwriting an existing file.

#### Option C — Edit `holdings.csv` directly (no `scheme_code` required)
Copy `holdings.example.csv` to `holdings.csv` and fill in **any** identifier in the `scheme` column — AMFI `scheme_code`, **ISIN**, or **plain fund name**:

```csv
scheme,units,invested,label
122639,142.581,100000,Parag Parikh Flexi Cap Direct Growth
INF846K01K35,85.204,75000,Axis Small Cap Direct Growth
SBI Small Cap Fund Direct Plan Growth,210.500,50000,
```

*(Backward compatible with `scheme_code,units,invested,label`.)*

Verify every row resolves cleanly before connecting your MCP client:
```bash
npm run check
```

#### Option D — Screenshot in Chat
Take a screenshot of your MFCentral CAS summary (blurring PAN/folio numbers if you prefer), drop it into your AI client, and ask it to call `upsert_holding` for each fund.

---

### 3. Add to Your MCP Client

Add the following entry to your MCP config (replace `/absolute/path/to/mf-tracker-mcp`):

* **Antigravity:** `~/.gemini/config/mcp_config.json`
* **Claude Desktop:** `~/Library/Application Support/Claude/claude_desktop_config.json` (macOS) or `%APPDATA%\Claude\claude_desktop_config.json` (Windows)
* **Cursor:** `~/.cursor/mcp.json`

```json
{
  "mcpServers": {
    "mf-tracker": {
      "command": "node",
      "args": ["/absolute/path/to/mf-tracker-mcp/server.mts"]
    }
  }
}
```

*(If you use `nvm` and your GUI app cannot find `node`, replace `"node"` with the output of `which node`.)*

Optionally set `MF_HOLDINGS_FILE` in `env` to point at a CSV stored outside the repo (honored by `server.mts`, `scripts/ui.mts`, and `scripts/import_cas.py`). For `npm run ui`, you can also set `PYTHON_BIN` to override the auto-detected `.venv` Python interpreter.

---

## Available MCP Tools

| Tool | Description |
| :--- | :--- |
| `search_schemes(query, limit?, refresh?)` | Search AMFI's daily `NAVAll.txt` by name, AMC, ISIN, or code. |
| `get_nav(scheme, refresh?)` | Latest & previous NAV, date, and 1-day change (accepts code, ISIN, or name). |
| `get_portfolio(sort_by?, refresh?)` | Full portfolio valuation, P&L, 1D move, weights, **Direct vs. Regular split**, **asset class & AMC breakdown**, and stale-NAV warnings. |
| `get_nav_history(scheme, period?, refresh?)` | Trailing returns (`1m`, `3m`, `6m`, `1y`, `3y`, `5y`, since inception) and sampled NAV points. |
| `upsert_holding(scheme, units, invested?, label?)` | Add or update a holding using code, ISIN, or plain fund name. |
| `remove_holding(scheme)` | Remove a holding from `holdings.csv`. |

*(CAS PDF parsing is **intentionally not exposed as an MCP tool** — use `npm run ui` or `npm run import-cas` locally so PDF passwords and raw statements can never enter an AI chat.)*

---

## Privacy & Security Notes
* **Hard boundary for CAS PDFs:** The MCP server (`server.mts`) contains **no** HTTP server, **no** file-upload code, and **no** tool that accepts PDF files or passwords. The optional browser UI lives separately in `scripts/ui.mts` (`127.0.0.1` only, with `Host`/`Origin`/CSRF checks and auto-shutdown after saving). Want zero browser and zero `/tmp` copy? Use `npm run import-cas` instead. Both paths use `scripts/import_cas.py` offline and strip PAN, email, mobile, and folio numbers before writing `holdings.csv`.
* **No personal data in git:** `.gitignore` excludes `holdings.csv`, `*.bak`, `*.pdf`, `data/`, and `.venv/` so your portfolio data and local environment are never committed.
* **Restricted file permissions:** `holdings.csv`, `holdings.csv.bak`, and cache files under `data/` are written with `0o600` (`data/` dir `0o700`) and spreadsheet formula prefixes (`=`, `+`, `-`, `@`, `\t`, `\r`) are neutralized in CSV output.
* **Read-only public calls:** Outbound HTTP requests are strictly read-only GETs to `amfiindia.com` and `api.mfapi.in` — only public `scheme_code` values are ever sent.
* **What the LLM sees:** When you call `get_portfolio`, only your held fund names/codes, units, invested amounts, computed valuations, and the CSV basename (not your full filesystem path) are returned — never PAN, email, phone, folio numbers, or passwords.

---

## Limitations
* Mutual fund NAVs update **once per business day** (late evening IST). International/FoF funds often lag by 1–2 days; `get_portfolio` flags those automatically.
* Tracks current units & invested cost (simple absolute P&L), not transaction-level XIRR.
* Public endpoints (`amfiindia.com`, `api.mfapi.in`) have no formal SLA; responses are cached locally for 6 hours under `data/`.

## License
MIT
