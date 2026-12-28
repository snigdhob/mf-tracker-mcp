#!/usr/bin/env python3
"""
Optional CAS PDF importer for mf-tracker-mcp.

Parses password-protected MFCentral / CAMS / KFintech CAS PDFs locally using
`casparser`, strips all personal identifiers (PAN, email, mobile, folio numbers),
aggregates holdings across duplicate folios, and outputs or writes holdings.csv.

Install optional dependency:
    python3 -m pip install casparser

Usage (interactive CLI — password prompt is hidden, never saved):
    python3 scripts/import_cas.py ~/Downloads/cas_statement.pdf
    python3 scripts/import_cas.py ~/Downloads/cas_statement.pdf --dry-run

Usage (programmatic JSON mode — password read from stdin):
    printf '%s' "$PASSWORD" | python3 scripts/import_cas.py path/to/cas.pdf --json --password-stdin
"""

from __future__ import annotations

import argparse
import csv
import getpass
import json
import os
import re
import sys
from decimal import Decimal, InvalidOperation
from pathlib import Path

DEFAULT_HOLDINGS_FILENAME = "holdings.csv"
DEFAULT_DATA_DIRNAME = "data"
AMFI_CACHE_FILENAME = "amfi_cache.json"
BACKUP_SUFFIX = ".bak"
ENV_HOLDINGS_FILE = "MF_HOLDINGS_FILE"
ENV_DATA_DIR = "MF_DATA_DIR"
CSV_HEADERS = ["scheme", "units", "invested", "label"]
MUTUAL_FUND_ISIN_PREFIX = "INF"
DEMAT_FILE_TYPES = {"NSDL", "CDSL"}
FORMULA_PREFIXES = ("=", "+", "-", "@", "\t", "\r")
MIN_ACTIVE_UNITS = 1e-6
PRIVATE_FILE_MODE = 0o600
MAX_ERROR_LENGTH = 200
AMFI_ETF_CATEGORY_RE = re.compile(r"\betfs?\b|exchange traded fund", re.I)


def _to_float(val) -> float:
    if val is None:
        return 0.0
    if isinstance(val, (int, float)):
        return float(val)
    if isinstance(val, Decimal):
        return float(val)
    s = str(val).replace(",", "").strip()
    if not s:
        return 0.0
    try:
        return float(Decimal(s))
    except (InvalidOperation, ValueError):
        return 0.0


def _to_dict(obj):
    if hasattr(obj, "model_dump"):
        return obj.model_dump()
    if hasattr(obj, "dict"):
        return obj.dict()
    return obj


def _has_account_mutual_funds(data: dict) -> bool:
    """Return True if an NSDL/CDSL CAS payload contains any mutual_funds entries."""
    for account in data.get("accounts") or []:
        if account.get("mutual_funds"):
            return True
    return False


def _is_demat_only_statement(data: dict) -> bool:
    """Return True if parsed CAS has no mutual fund folios or account mutual funds."""
    if data.get("folios") or _has_account_mutual_funds(data):
        return False
    raw_type = data.get("file_type")
    if hasattr(raw_type, "value"):
        raw_type = raw_type.value
    file_type = str(raw_type or "").strip().upper()
    if file_type in DEMAT_FILE_TYPES:
        return True
    if data.get("demat_accounts"):
        return True
    return False


def _sanitize_csv_cell(value: str) -> str:
    """Neutralize spreadsheet formula injection prefixes for Excel/Sheets safety."""
    text = str(value)
    if text and text[0] in FORMULA_PREFIXES:
        return "'" + text
    return text


_FOF_RE = re.compile(r"\b(?:FOF|FUND\s+OF\s+FUNDS?)\b", re.I)
_ETF_TYPE_RE = re.compile(r"\bETFS?\b", re.I)
_ETF_NAME_RE = re.compile(
    r"(?:\b(?:ETF|ETFS|BEES|IETF|EXCHANGE\s+TRADED\s+FUNDS?)\b"
    r"|[A-Z0-9]+(?:BEES|IETF)\b)",
    re.I,
)


def _load_amfi_etf_lookup() -> tuple[set[str], set[str]]:
    """Read local data/amfi_cache.json (offline only) and return ETF codes and ISINs."""
    data_dir = Path(
        os.environ.get(ENV_DATA_DIR)
        or Path(__file__).resolve().parent.parent / DEFAULT_DATA_DIRNAME
    )
    cache_path = data_dir / AMFI_CACHE_FILENAME
    etf_codes: set[str] = set()
    etf_isins: set[str] = set()
    if not cache_path.is_file():
        return etf_codes, etf_isins
    try:
        payload = json.loads(cache_path.read_text(encoding="utf-8"))
        for s in payload.get("schemes") or []:
            category = str(s.get("category") or "")
            if not AMFI_ETF_CATEGORY_RE.search(category):
                continue
            code = str(s.get("scheme_code") or "").strip()
            if code:
                etf_codes.add(code)
            for field in ("isin_growth", "isin_reinvest"):
                isin_val = str(s.get(field) or "").strip().upper()
                if isin_val:
                    etf_isins.add(isin_val)
    except (OSError, ValueError, TypeError):
        return set(), set()
    return etf_codes, etf_isins


def _is_etf(
    name: str,
    mf_type: str | None = None,
    *,
    isin: str | None = None,
    amfi: str | None = None,
    amfi_etf_codes: set[str] | None = None,
    amfi_etf_isins: set[str] | None = None,
) -> bool:
    """Return True for exchange-traded funds while preserving ETF Fund-of-Funds (FoFs)."""
    if amfi and amfi_etf_codes and amfi in amfi_etf_codes:
        return True
    if isin and amfi_etf_isins and isin.upper() in amfi_etf_isins:
        return True
    if name and _FOF_RE.search(name):
        return False
    if mf_type and _FOF_RE.search(mf_type):
        return False
    if mf_type and _ETF_TYPE_RE.search(mf_type):
        return True
    if name and _ETF_NAME_RE.search(name):
        return True
    return False


def _add_holding(
    aggregated: dict[str, dict],
    warnings: list[str],
    *,
    name: str,
    isin: str | None,
    amfi: str | None,
    mf_type: str | None = None,
    amfi_etf_codes: set[str] | None = None,
    amfi_etf_isins: set[str] | None = None,
    units: float,
    cost: float,
    value: float,
    nav: float,
    val_date_str: str | None,
) -> bool:
    """Validate and merge a single mutual fund holding into `aggregated`.

    Returns True if skipped as an ETF (so caller can emit a count-only warning).
    """
    if units <= MIN_ACTIVE_UNITS:
        return False

    # Indian mutual fund ISINs start with "INF"; skip stocks ("INE") and G-Secs/SGBs ("IN0").
    if isin and not isin.upper().startswith(MUTUAL_FUND_ISIN_PREFIX):
        warnings.append(
            f"Skipped non-mutual-fund security ({isin}): {name or 'unnamed'}."
        )
        return False
    if _is_etf(
        name,
        mf_type,
        isin=isin,
        amfi=amfi,
        amfi_etf_codes=amfi_etf_codes,
        amfi_etf_isins=amfi_etf_isins,
    ):
        return True
    if not isin and not amfi and name:
        warnings.append(
            f"'{name}' had no ISIN or AMFI code in the CAS PDF; verify it is a mutual fund."
        )

    # Key priority: exact AMFI code > exact ISIN > normalized name
    key = amfi or isin or name.lower()
    if not key:
        warnings.append("Skipped an unnamed scheme with positive units.")
        return False

    if key in aggregated:
        entry = aggregated[key]
        entry["units"] = round(entry["units"] + units, 4)
        entry["invested"] = round(entry["invested"] + cost, 2)
        entry["market_value"] = round(entry["market_value"] + value, 2)
        if not entry["scheme_code"] and amfi:
            entry["scheme_code"] = amfi
        if not entry["isin"] and isin:
            entry["isin"] = isin
        if not entry["nav"] and nav:
            entry["nav"] = round(nav, 4)
        if val_date_str and (not entry["nav_date"] or val_date_str > entry["nav_date"]):
            entry["nav_date"] = val_date_str
    else:
        # Best identifier to put in the CSV `scheme` column
        scheme_id = amfi or isin or name
        aggregated[key] = {
            "scheme": scheme_id,
            "scheme_code": amfi,
            "isin": isin,
            "units": round(units, 4),
            "invested": round(cost, 2),
            "market_value": round(value, 2),
            "nav": round(nav, 4) if nav else None,
            "nav_date": val_date_str,
            "label": name,
        }
    return False


def _extract_holdings(
    data: dict,
    amfi_etf_codes: set[str] | None = None,
    amfi_etf_isins: set[str] | None = None,
) -> tuple[list[dict], list[str], str | None]:
    """Aggregate active mutual fund holdings across CAMS/KFintech/NSDL/CDSL while stripping PII."""
    if amfi_etf_codes is None or amfi_etf_isins is None:
        loaded_codes, loaded_isins = _load_amfi_etf_lookup()
        amfi_etf_codes = loaded_codes if amfi_etf_codes is None else amfi_etf_codes
        amfi_etf_isins = loaded_isins if amfi_etf_isins is None else amfi_etf_isins

    aggregated: dict[str, dict] = {}
    warnings: list[str] = []
    latest_date: str | None = None
    ignored_etfs = 0

    def track_date(raw_date) -> str | None:
        nonlocal latest_date
        if not raw_date:
            return None
        date_str = str(raw_date)
        if not latest_date or date_str > latest_date:
            latest_date = date_str
        return date_str

    # 1. RTA statements (CAMS / KFintech / MFCentral): data["folios"][]["schemes"]
    for folio in data.get("folios") or []:
        for scheme in folio.get("schemes") or []:
            valuation = scheme.get("valuation") or {}
            if _add_holding(
                aggregated,
                warnings,
                name=str(scheme.get("scheme") or "").strip(),
                isin=str(scheme.get("isin") or "").strip() or None,
                amfi=str(scheme.get("amfi") or "").strip() or None,
                mf_type=str(scheme.get("type") or "").strip() or None,
                amfi_etf_codes=amfi_etf_codes,
                amfi_etf_isins=amfi_etf_isins,
                units=_to_float(scheme.get("close")),
                cost=_to_float(valuation.get("cost")),
                value=_to_float(valuation.get("value")),
                nav=_to_float(valuation.get("nav")),
                val_date_str=track_date(valuation.get("date")),
            ):
                ignored_etfs += 1

    # 2. Depository statements (NSDL / CDSL eCAS): data["accounts"][]["mutual_funds"]
    #    Explicitly ignore equities, bonds, NPS, owners, DP ID, client ID, folio, and UCC.
    statement_period = data.get("statement_period") or {}
    period_to = track_date(statement_period.get("to")) if data.get("accounts") else None
    ignored_equities = 0
    ignored_bonds = 0

    for account in data.get("accounts") or []:
        ignored_equities += len(account.get("equities") or [])
        ignored_bonds += len(account.get("bonds") or [])
        for mf in account.get("mutual_funds") or []:
            units = _to_float(mf.get("balance"))
            total_cost = mf.get("total_cost")
            if total_cost is None and mf.get("avg_cost") is not None:
                cost = _to_float(mf.get("avg_cost")) * units
            else:
                cost = _to_float(total_cost)
            if _add_holding(
                aggregated,
                warnings,
                name=str(mf.get("name") or "").strip(),
                isin=str(mf.get("isin") or "").strip() or None,
                amfi=str(mf.get("amfi") or "").strip() or None,
                mf_type=str(mf.get("type") or "").strip() or None,
                amfi_etf_codes=amfi_etf_codes,
                amfi_etf_isins=amfi_etf_isins,
                units=units,
                cost=cost,
                value=_to_float(mf.get("value")),
                nav=_to_float(mf.get("nav")),
                val_date_str=period_to,
            ):
                ignored_etfs += 1

    if ignored_etfs:
        warnings.append(f"Ignored {ignored_etfs} ETF holding(s) (mutual funds only).")

    if ignored_equities or ignored_bonds:
        parts = []
        if ignored_equities:
            parts.append(f"{ignored_equities} equity/stock")
        if ignored_bonds:
            parts.append(f"{ignored_bonds} bond")
        warnings.append(
            f"Ignored {' and '.join(parts)} holding(s) from demat accounts (mutual funds only)."
        )

    holdings = sorted(
        aggregated.values(),
        key=lambda x: x["market_value"],
        reverse=True,
    )

    missing_cost = sum(1 for h in holdings if h["invested"] <= 0)
    if missing_cost:
        warnings.append(
            f"{missing_cost} holding(s) had no cost basis in the CAS PDF "
            "(summary CAS reports sometimes omit invested value)."
        )

    return holdings, warnings, latest_date


def _backup_existing(output_path: Path) -> Path | None:
    """Copy an existing non-empty CSV to <name>.bak with 0o600 permissions before overwrite."""
    if not output_path.is_file():
        return None
    try:
        if output_path.stat().st_size == 0:
            return None
    except OSError:
        return None

    backup_path = output_path.with_name(output_path.name + BACKUP_SUFFIX)
    content = output_path.read_bytes()
    flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC
    fd = os.open(str(backup_path), flags, PRIVATE_FILE_MODE)
    with os.fdopen(fd, "wb") as f:
        f.write(content)
    try:
        os.chmod(backup_path, PRIVATE_FILE_MODE)
    except OSError:
        pass
    return backup_path


def _write_csv(holdings: list[dict], output_path: Path) -> Path | None:
    output_path.parent.mkdir(parents=True, exist_ok=True)
    backup_path = _backup_existing(output_path)
    flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC
    fd = os.open(str(output_path), flags, PRIVATE_FILE_MODE)
    with os.fdopen(fd, "w", newline="", encoding="utf-8") as f:
        writer = csv.writer(f)
        writer.writerow(CSV_HEADERS)
        for h in holdings:
            writer.writerow([
                _sanitize_csv_cell(h["scheme"]),
                f"{h['units']:.4f}".rstrip("0").rstrip("."),
                f"{h['invested']:.2f}",
                _sanitize_csv_cell(h["label"]),
            ])
    try:
        os.chmod(output_path, PRIVATE_FILE_MODE)
    except OSError:
        pass
    return backup_path


def _emit_error(message: str, json_mode: bool, code: int = 1) -> None:
    if json_mode:
        print(json.dumps({"ok": False, "error": message}))
    else:
        print(f"Error: {message}", file=sys.stderr)
    sys.exit(code)


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Parse a local Indian CAS PDF into holdings.csv (no PII stored)."
    )
    parser.add_argument("pdf_path", help="Path to the CAS PDF file")
    default_output = (
        os.environ.get(ENV_HOLDINGS_FILE)
        or str(Path(__file__).resolve().parent.parent / DEFAULT_HOLDINGS_FILENAME)
    )
    parser.add_argument(
        "--output",
        default=default_output,
        help=f"Destination CSV path (default: ${ENV_HOLDINGS_FILE} or ./{DEFAULT_HOLDINGS_FILENAME})",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Preview parsed holdings without writing holdings.csv",
    )
    parser.add_argument(
        "--json",
        action="store_true",
        help="Emit JSON result to stdout (used by scripts/ui.mts / local web UI)",
    )
    parser.add_argument(
        "--password-stdin",
        action="store_true",
        help="Read PDF password from stdin instead of prompting interactively",
    )
    args = parser.parse_args()

    pdf_path = Path(os.path.expanduser(args.pdf_path)).resolve()
    if not pdf_path.is_file():
        _emit_error(f"PDF file not found: {pdf_path}", args.json)

    try:
        import casparser  # type: ignore
    except ImportError:
        _emit_error(
            "Optional dependency 'casparser' is not installed. "
            "Install it with: python3 -m pip install casparser",
            args.json,
        )

    if args.password_stdin:
        password = sys.stdin.read().rstrip("\r\n")
    else:
        password = getpass.getpass("CAS PDF password (hidden, never saved): ")

    try:
        raw = casparser.read_cas_pdf(str(pdf_path), password)
    except Exception as exc:
        err_line = (
            str(exc).strip().splitlines()[0][:MAX_ERROR_LENGTH]
            if str(exc).strip()
            else type(exc).__name__
        )
        _emit_error(f"Failed to parse CAS PDF ({type(exc).__name__}): {err_line}", args.json)
    finally:
        # Drop password reference immediately
        password = ""

    data = _to_dict(raw)
    if _is_demat_only_statement(data):
        _emit_error(
            "This looks like an NSDL/CDSL demat statement (stocks/bonds). "
            "Please upload a Mutual Fund CAS PDF from MFCentral, CAMS, or KFintech.",
            args.json,
        )

    holdings, warnings, latest_date = _extract_holdings(data)

    if not holdings:
        _emit_error(
            "No holdings with positive unit balance were found in this CAS PDF.",
            args.json,
        )

    output_path = Path(os.path.expanduser(args.output)).resolve()
    backup_path: Path | None = None
    if not args.dry_run:
        backup_path = _write_csv(holdings, output_path)

    result = {
        "ok": True,
        "count": len(holdings),
        "latest_nav_date": latest_date,
        "dry_run": bool(args.dry_run),
        "output_file": None if args.dry_run else str(output_path),
        "backup_file": str(backup_path) if backup_path else None,
        "holdings": holdings,
        "warnings": warnings,
    }

    if args.json:
        print(json.dumps(result, indent=2))
    else:
        action = "Preview (not saved)" if args.dry_run else f"Saved to {output_path}"
        print(f"\nParsed {len(holdings)} active holding(s) — {action}\n")
        if backup_path:
            print(f"Backup of previous file saved to {backup_path}\n")
        for h in holdings:
            tag = f"AMFI {h['scheme_code']}" if h["scheme_code"] else (h["isin"] or "NAME")
            print(
                f"  - [{tag}] {h['label']}\n"
                f"      Units: {h['units']} | Invested: ₹{h['invested']:,.2f} | "
                f"CAS Value: ₹{h['market_value']:,.2f}"
            )
        for w in warnings:
            print(f"\nWarning: {w}")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
