"""Unit and CLI tests for scripts/import_cas.py (zero external dependencies)."""

from __future__ import annotations

import csv
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import unittest
from decimal import Decimal
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SCRIPT_PATH = ROOT / "scripts" / "import_cas.py"

spec = importlib.util.spec_from_file_location("import_cas", SCRIPT_PATH)
assert spec and spec.loader
import_cas = importlib.util.module_from_spec(spec)
spec.loader.exec_module(import_cas)


class MockModelDump:
    def __init__(self, payload: dict):
        self._payload = payload

    def model_dump(self) -> dict:
        return self._payload


class MockLegacyDict:
    def __init__(self, payload: dict):
        self._payload = payload

    def dict(self) -> dict:
        return self._payload


class TestHelpers(unittest.TestCase):
    def test_to_float_variants(self):
        self.assertEqual(import_cas._to_float(None), 0.0)
        self.assertEqual(import_cas._to_float(""), 0.0)
        self.assertEqual(import_cas._to_float("  "), 0.0)
        self.assertEqual(import_cas._to_float("invalid"), 0.0)
        self.assertEqual(import_cas._to_float(12), 12.0)
        self.assertEqual(import_cas._to_float(3.14), 3.14)
        self.assertEqual(import_cas._to_float(Decimal("123.45")), 123.45)
        self.assertEqual(import_cas._to_float("1,23,456.78"), 123456.78)

    def test_to_dict_variants(self):
        sample = {"a": 1}
        self.assertEqual(import_cas._to_dict(MockModelDump(sample)), sample)
        self.assertEqual(import_cas._to_dict(MockLegacyDict(sample)), sample)
        self.assertEqual(import_cas._to_dict(sample), sample)


class TestExtractHoldings(unittest.TestCase):
    def test_strips_all_pii_and_ignores_demat_accounts(self):
        fake_cas = {
            "investor_info": {
                "name": "SECRET INVESTOR NAME",
                "email": "secret@example.com",
                "mobile": "9999999999",
                "address": "123 Secret Street",
            },
            "demat_accounts": [
                {
                    "boid": "1234567890123456",
                    "equities": [
                        {
                            "name": "RELIANCE INDUSTRIES LTD",
                            "isin": "INE002A01018",
                            "units": 50,
                            "value": 150000,
                        }
                    ],
                }
            ],
            "folios": [
                {
                    "folio": "9876543210/01",
                    "PAN": "ABCDE1234F",
                    "amc": "PPFAS Mutual Fund",
                    "schemes": [
                        {
                            "scheme": "Parag Parikh Flexi Cap Fund - Direct Plan - Growth",
                            "isin": "INF879O01027",
                            "amfi": "122639",
                            "close": "100.5000",
                            "valuation": {
                                "cost": "50000.00",
                                "value": "75000.00",
                                "nav": "74.6269",
                                "date": "2026-12-26",
                            },
                        }
                    ],
                }
            ],
        }

        holdings, warnings, latest_date = import_cas._extract_holdings(fake_cas)
        self.assertEqual(len(holdings), 1)
        self.assertEqual(warnings, [])
        self.assertEqual(latest_date, "2026-12-26")

        serialized = json.dumps(holdings)
        for forbidden in [
            "SECRET INVESTOR NAME",
            "secret@example.com",
            "9999999999",
            "123 Secret Street",
            "9876543210",
            "ABCDE1234F",
            "RELIANCE",
            "INE002A01018",
            "1234567890123456",
        ]:
            self.assertNotIn(forbidden, serialized)

    def test_aggregates_duplicate_folios_and_sorts_by_value(self):
        fake_cas = {
            "folios": [
                {
                    "folio": "111/01",
                    "schemes": [
                        {
                            "scheme": "Fund A Direct Growth",
                            "isin": "INF111A01001",
                            "amfi": "100001",
                            "close": "10.1234",
                            "valuation": {"cost": "1000", "value": "1200", "nav": "118.54", "date": "2026-12-20"},
                        },
                        {
                            "scheme": "Fund B Direct Growth",
                            "isin": "INF222B01002",
                            "amfi": "200002",
                            "close": "50",
                            "valuation": {"cost": "4000", "value": "9000", "nav": "180", "date": "2026-12-25"},
                        },
                    ],
                },
                {
                    "folio": "222/02",
                    "schemes": [
                        {
                            "scheme": "Fund A Direct Growth",
                            "isin": "INF111A01001",
                            "amfi": "100001",
                            "close": "5.5",
                            "valuation": {"cost": "500", "value": "650", "nav": "118.54", "date": "2026-12-26"},
                        }
                    ],
                },
            ]
        }

        holdings, warnings, latest_date = import_cas._extract_holdings(fake_cas)
        self.assertEqual(warnings, [])
        self.assertEqual(latest_date, "2026-12-26")
        self.assertEqual([h["scheme_code"] for h in holdings], ["200002", "100001"])
        self.assertEqual(holdings[1]["units"], 15.6234)
        self.assertEqual(holdings[1]["invested"], 1500.0)
        self.assertEqual(holdings[1]["market_value"], 1850.0)

    def test_skips_zero_units_warns_missing_cost_and_unnamed_scheme(self):
        fake_cas = {
            "folios": [
                {
                    "schemes": [
                        {"scheme": "Redeemed Fund", "amfi": "111", "close": "0", "valuation": {"value": "0"}},
                        {"scheme": "Dust Fund", "amfi": "222", "close": "0.0000001", "valuation": {"value": "0"}},
                        {"scheme": "", "isin": "", "amfi": "", "close": "5", "valuation": {"value": "100"}},
                        {"scheme": "No Cost Fund", "isin": "INF333C01003", "close": "10", "valuation": {"value": "500"}},
                    ]
                }
            ]
        }

        holdings, warnings, _ = import_cas._extract_holdings(fake_cas)
        self.assertEqual(len(holdings), 1)
        self.assertEqual(holdings[0]["scheme"], "INF333C01003")
        self.assertTrue(any("unnamed" in w.lower() for w in warnings))
        self.assertTrue(any("no cost basis" in w.lower() for w in warnings))

    def test_warns_when_both_isin_and_amfi_missing(self):
        fake_cas = {
            "folios": [
                {
                    "schemes": [
                        {
                            "scheme": "Unverified Name Only Entry",
                            "close": "10",
                            "valuation": {"cost": "100", "value": "120"},
                        }
                    ]
                }
            ]
        }

        holdings, warnings, _ = import_cas._extract_holdings(fake_cas)
        self.assertEqual(len(holdings), 1)
        self.assertTrue(any("no isin or amfi" in w.lower() for w in warnings))

    def test_skips_non_inf_isin_securities_with_warning(self):
        fake_cas = {
            "folios": [
                {
                    "schemes": [
                        {
                            "scheme": "Reliance Industries Ltd",
                            "isin": "INE002A01018",
                            "close": "10",
                            "valuation": {"cost": "25000", "value": "30000"},
                        },
                        {
                            "scheme": "Sovereign Gold Bond",
                            "isin": "IN0020220010",
                            "close": "5",
                            "valuation": {"cost": "25000", "value": "35000"},
                        },
                        {
                            "scheme": "Parag Parikh Flexi Cap Direct Growth",
                            "isin": "INF879O01027",
                            "amfi": "122639",
                            "close": "10",
                            "valuation": {"cost": "500", "value": "800"},
                        },
                    ]
                }
            ]
        }

        holdings, warnings, _ = import_cas._extract_holdings(fake_cas)
        self.assertEqual([h["scheme_code"] for h in holdings], ["122639"])
        self.assertEqual(len(warnings), 2)
        self.assertTrue(any("INE002A01018" in w for w in warnings))
        self.assertTrue(any("IN0020220010" in w for w in warnings))

    def test_is_demat_only_statement(self):
        self.assertTrue(import_cas._is_demat_only_statement({"file_type": "NSDL", "folios": []}))
        self.assertTrue(import_cas._is_demat_only_statement({"file_type": "cdsl"}))
        self.assertTrue(import_cas._is_demat_only_statement({"demat_accounts": [{"boid": "123"}]}))
        self.assertTrue(
            import_cas._is_demat_only_statement(
                {"file_type": "NSDL", "accounts": [{"equities": [{"isin": "INE002A01018"}], "mutual_funds": []}]}
            )
        )
        self.assertFalse(import_cas._is_demat_only_statement({"file_type": "CAMS", "folios": [{}]}))
        self.assertFalse(import_cas._is_demat_only_statement({"demat_accounts": [{}], "folios": [{}]}))
        self.assertFalse(
            import_cas._is_demat_only_statement(
                {"file_type": "NSDL", "accounts": [{"equities": [{}], "mutual_funds": [{"isin": "INF879O01027"}]}]}
            )
        )

    def test_extracts_only_mutual_funds_from_nsdl_cdsl_combined_statement(self):
        fake_nsdl_cas = {
            "file_type": "NSDL",
            "statement_period": {"from": "2026-11-01", "to": "2026-11-30"},
            "investor_info": {"name": "SECRET OWNER", "email": "secret@example.com", "mobile": "9999999999"},
            "nps": {"pran": "110099999999", "value": "50000"},
            "accounts": [
                {
                    "name": "CDSL Demat Account",
                    "type": "CDSL",
                    "dp_id": "12081600",
                    "client_id": "00112233",
                    "owners": [{"name": "SECRET OWNER", "pan": "ABCDE1234F"}],
                    "equities": [
                        {"name": "RELIANCE INDUSTRIES LTD", "isin": "INE002A01018", "num_shares": 10, "value": 30000},
                    ],
                    "bonds": [
                        {"name": "GOVT BOND 2030", "isin": "IN0020200010", "units": 2, "value": 2000},
                    ],
                    "mutual_funds": [
                        {
                            "name": "Parag Parikh Flexi Cap Fund Direct Growth",
                            "isin": "INF879O01027",
                            "amfi": "122639",
                            "balance": Decimal("10.0"),
                            "nav": Decimal("80.0"),
                            "value": Decimal("800.0"),
                            "total_cost": Decimal("500.0"),
                            "folio": "DEMAT/001",
                            "ucc": "UCC123",
                        },
                        {
                            "name": "Sneaked Equity In MF List",
                            "isin": "INE009A01021",
                            "balance": Decimal("5"),
                            "nav": Decimal("1500"),
                            "value": Decimal("7500"),
                        },
                    ],
                },
                {
                    "name": "Mutual Fund Folios",
                    "type": "MF",
                    "equities": [],
                    "bonds": [],
                    "mutual_funds": [
                        {
                            "name": "Parag Parikh Flexi Cap Fund Direct Growth",
                            "isin": "INF879O01027",
                            "amfi": "122639",
                            "balance": Decimal("5.5"),
                            "nav": Decimal("80.0"),
                            "value": Decimal("440.0"),
                            "avg_cost": Decimal("60.0"),
                            "total_cost": None,
                            "folio": "77777/02",
                        },
                        {
                            "name": "Axis Small Cap Direct Growth",
                            "isin": "INF846K01K35",
                            "amfi": None,
                            "balance": Decimal("20.0"),
                            "nav": Decimal("100.0"),
                            "value": Decimal("2000.0"),
                            "total_cost": Decimal("1500.0"),
                            "folio": "88888/03",
                        },
                    ],
                },
            ],
        }

        self.assertFalse(import_cas._is_demat_only_statement(fake_nsdl_cas))
        holdings, warnings, latest_date = import_cas._extract_holdings(fake_nsdl_cas)
        self.assertEqual(latest_date, "2026-11-30")
        self.assertEqual([h["isin"] for h in holdings], ["INF846K01K35", "INF879O01027"])
        # Aggregated PPFAS across CDSL demat + MF folio (avg_cost fallback: 60 * 5.5 = 330)
        ppfas = holdings[1]
        self.assertEqual(ppfas["units"], 15.5)
        self.assertEqual(ppfas["invested"], 830.0)
        self.assertEqual(ppfas["market_value"], 1240.0)
        self.assertEqual(ppfas["nav_date"], "2026-11-30")

        serialized = json.dumps(holdings)
        for forbidden in [
            "SECRET OWNER",
            "secret@example.com",
            "9999999999",
            "ABCDE1234F",
            "12081600",
            "00112233",
            "DEMAT/001",
            "UCC123",
            "77777/02",
            "88888/03",
            "110099999999",
            "RELIANCE",
            "INE002A01018",
            "INE009A01021",
            "GOVT BOND",
            "IN0020200010",
        ]:
            self.assertNotIn(forbidden, serialized)

        self.assertTrue(any("1 equity/stock and 1 bond" in w for w in warnings))
        self.assertTrue(any("INE009A01021" in w for w in warnings))
        # Ensure ignored demat stock ticker/ISIN does NOT leak into the summary warning
        ignored_warning = next(w for w in warnings if "Ignored" in w)
        self.assertNotIn("RELIANCE", ignored_warning)
        self.assertNotIn("INE002A01018", ignored_warning)

    def test_skips_etfs_but_keeps_etf_fofs(self):
        fake_cas = {
            "file_type": "NSDL",
            "accounts": [
                {
                    "type": "CDSL Demat Account",
                    "mutual_funds": [
                        {"name": "Nippon India ETF Nifty BeES", "isin": "INF204KB14I2", "balance": Decimal("10"), "nav": Decimal("250"), "value": Decimal("2500"), "total_cost": Decimal("2000")},
                        {"name": "GOLDBEES", "isin": "INF204KB17I5", "balance": Decimal("5"), "nav": Decimal("60"), "value": Decimal("300"), "total_cost": Decimal("250")},
                        {"name": "ICICI Prudential Nifty IETF", "isin": "INF109KC1NS5", "balance": Decimal("2"), "nav": Decimal("250"), "value": Decimal("500"), "total_cost": Decimal("400")},
                        {"name": "Aditya Birla Sun Life Silver ETF FOF - Direct Plan - Growth", "isin": "INF209KB19Y1", "amfi": "149780", "balance": Decimal("100"), "nav": Decimal("15"), "value": Decimal("1500"), "total_cost": Decimal("1200")},
                        {"name": "Baroda BNP Paribas Gold ETF Fund of Fund - Direct Growth", "isin": "INF251K01TT1", "balance": Decimal("50"), "nav": Decimal("12"), "value": Decimal("600"), "total_cost": Decimal("500")},
                    ],
                }
            ],
        }

        holdings, warnings, _ = import_cas._extract_holdings(fake_cas)
        self.assertEqual([h["isin"] for h in holdings], ["INF209KB19Y1", "INF251K01TT1"])
        self.assertTrue(any("3 ETF" in w for w in warnings))
        etf_warning = next(w for w in warnings if "ETF" in w)
        self.assertNotIn("GOLDBEES", etf_warning)
        self.assertNotIn("INF204KB14I2", etf_warning)

    def test_cli_skips_truncated_etf_via_local_amfi_cache(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            data_dir = tmp_path / "data"
            data_dir.mkdir()
            (data_dir / "amfi_cache.json").write_text(
                json.dumps(
                    {
                        "version": 2,
                        "schemes": [
                            {
                                "scheme_code": "114984",
                                "isin_growth": "INF247L01AP3",
                                "scheme_name": "Motilal Oswal Nasdaq 100 ETF",
                                "category": "Open Ended Schemes(Other Scheme - Other  ETFs)",
                            },
                            {
                                "scheme_code": "145552",
                                "isin_growth": "INF247L01718",
                                "scheme_name": "Motilal Oswal Nasdaq 100 Fund of Fund",
                                "category": "Open Ended Schemes(Other Scheme - FoF Domestic)",
                            },
                        ],
                    }
                ),
                encoding="utf-8",
            )
            fake_pdf = tmp_path / "combined.pdf"
            fake_pdf.write_bytes(b"%PDF-1.4\n%fake\n")
            (tmp_path / "casparser.py").write_text(
                """
def read_cas_pdf(path, password):
    return {
        "file_type": "NSDL",
        "accounts": [{
            "type": "CDSL Demat Account",
            "mutual_funds": [
                {
                    "name": "MOTILAL OSWAL AMC LTD#MOTILAL OSWAL MF MOTILAL OSWAL NASDAQ 100",
                    "isin": "INF247L01AP3",
                    "balance": "10",
                    "nav": "170",
                    "value": "1700",
                    "total_cost": "1000",
                },
                {
                    "name": "Motilal Oswal Nasdaq 100 Fund of Fund",
                    "isin": "INF247L01718",
                    "amfi": "145552",
                    "balance": "20",
                    "nav": "35",
                    "value": "700",
                    "total_cost": "500",
                },
            ],
        }],
    }
""",
                encoding="utf-8",
            )

            env = os.environ.copy()
            env["MF_DATA_DIR"] = str(data_dir)
            env["PYTHONPATH"] = str(tmp_path) + (
                os.pathsep + env["PYTHONPATH"] if env.get("PYTHONPATH") else ""
            )

            proc = subprocess.run(
                [sys.executable, str(SCRIPT_PATH), str(fake_pdf), "--json", "--password-stdin", "--dry-run"],
                input="pw",
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc.returncode, 0)
            payload = json.loads(proc.stdout)
            self.assertEqual([h["scheme_code"] for h in payload["holdings"]], ["145552"])
            self.assertTrue(any("1 ETF" in w for w in payload["warnings"]))

    def test_identifier_priority_amfi_isin_name(self):
        fake_cas = {
            "folios": [
                {
                    "schemes": [
                        {"scheme": "Has Both", "isin": "INF001", "amfi": "101", "close": "1", "valuation": {"cost": "10", "value": "30"}},
                        {"scheme": "Has ISIN Only", "isin": "INF002", "amfi": "", "close": "1", "valuation": {"cost": "10", "value": "20"}},
                        {"scheme": "Name Only Fund", "isin": "", "amfi": "", "close": "1", "valuation": {"cost": "10", "value": "10"}},
                    ]
                }
            ]
        }

        holdings, _, _ = import_cas._extract_holdings(fake_cas)
        self.assertEqual([h["scheme"] for h in holdings], ["101", "INF002", "Name Only Fund"])


class TestWriteCsvAndCli(unittest.TestCase):
    def test_write_csv_formats_rows_sanitizes_formulas_and_sets_0600(self):
        with tempfile.TemporaryDirectory() as tmp:
            out_path = Path(tmp) / "sub" / "holdings.csv"
            backup_path = out_path.with_name(out_path.name + ".bak")

            # First write: no existing file -> no backup
            first = [
                {"scheme": "122639", "units": 10.5000, "invested": 1000.0, "label": "Fund, One"},
            ]
            self.assertIsNone(import_cas._write_csv(first, out_path))
            self.assertFalse(backup_path.exists())
            old_content = out_path.read_text(encoding="utf-8")

            # Loosen mode to verify overwrite tightens both output and backup to 0o600
            os.chmod(out_path, 0o644)

            holdings = [
                {"scheme": "122639", "units": 10.5000, "invested": 1000.0, "label": "Fund, One"},
                {"scheme": "=EVIL()", "units": 2.0000, "invested": 250.5, "label": "+SUM(A1:A2)"},
                {"scheme": "120503", "units": 1.0000, "invested": 100.0, "label": "@alert"},
            ]
            created_backup = import_cas._write_csv(holdings, out_path)
            self.assertEqual(created_backup, backup_path)
            self.assertTrue(backup_path.exists())
            self.assertEqual(backup_path.read_text(encoding="utf-8"), old_content)

            with out_path.open("r", encoding="utf-8", newline="") as f:
                rows = list(csv.reader(f))

            self.assertEqual(
                rows,
                [
                    ["scheme", "units", "invested", "label"],
                    ["122639", "10.5", "1000.00", "Fund, One"],
                    ["'=EVIL()", "2", "250.50", "'+SUM(A1:A2)"],
                    ["120503", "1", "100.00", "'@alert"],
                ],
            )
            if os.name == "posix":
                self.assertEqual(out_path.stat().st_mode & 0o777, 0o600)
                self.assertEqual(backup_path.stat().st_mode & 0o777, 0o600)

    def test_write_csv_skips_backup_for_empty_existing_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            out_path = Path(tmp) / "holdings.csv"
            backup_path = out_path.with_name(out_path.name + ".bak")
            out_path.write_text("", encoding="utf-8")
            self.assertIsNone(
                import_cas._write_csv(
                    [{"scheme": "122639", "units": 1.0, "invested": 100.0, "label": "Fund"}],
                    out_path,
                )
            )
            self.assertFalse(backup_path.exists())

    def test_cli_rejects_demat_only_statement(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            fake_pdf = tmp_path / "demat.pdf"
            fake_pdf.write_bytes(b"%PDF-1.4\n%fake\n")

            mock_mod = tmp_path / "casparser.py"
            mock_mod.write_text(
                """
def read_cas_pdf(path, password):
    return {
        "file_type": "NSDL",
        "demat_accounts": [{"equities": [{"isin": "INE002A01018", "units": 10}]}],
    }
""",
                encoding="utf-8",
            )

            env = os.environ.copy()
            env["PYTHONPATH"] = str(tmp_path) + (
                os.pathsep + env["PYTHONPATH"] if env.get("PYTHONPATH") else ""
            )

            proc = subprocess.run(
                [sys.executable, str(SCRIPT_PATH), str(fake_pdf), "--json", "--password-stdin", "--dry-run"],
                input="pw",
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc.returncode, 1)
            payload = json.loads(proc.stdout)
            self.assertFalse(payload["ok"])
            self.assertIn("demat", payload["error"].lower())

    def test_cli_honors_mf_holdings_file_env_and_truncates_errors(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            fake_pdf = tmp_path / "sample.pdf"
            fake_pdf.write_bytes(b"%PDF-1.4\n%fake\n")
            env_csv = tmp_path / "custom_holdings.csv"

            mock_mod = tmp_path / "casparser.py"
            mock_mod.write_text(
                """
def read_cas_pdf(path, password):
    if password == "BOOM":
        raise RuntimeError("FIRST LINE " + "X" * 300 + "\\nSECOND SECRET LINE")
    return {
        "folios": [{
            "schemes": [{
                "scheme": "PPFAS Flexi Cap Direct Growth",
                "isin": "INF879O01027",
                "amfi": "122639",
                "close": "5",
                "valuation": {"cost": "100", "value": "200", "nav": "40", "date": "2026-12-26"},
            }]
        }]
    }
""",
                encoding="utf-8",
            )

            env = os.environ.copy()
            env["MF_HOLDINGS_FILE"] = str(env_csv)
            env["PYTHONPATH"] = str(tmp_path) + (
                os.pathsep + env["PYTHONPATH"] if env.get("PYTHONPATH") else ""
            )

            # Non-JSON interactive dry-run output
            text_run = subprocess.run(
                [sys.executable, str(SCRIPT_PATH), str(fake_pdf), "--password-stdin", "--dry-run"],
                input="ok",
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(text_run.returncode, 0)
            self.assertIn("Preview (not saved)", text_run.stdout)
            self.assertFalse(env_csv.exists())

            # Default output honors MF_HOLDINGS_FILE (first write: no backup)
            save_run = subprocess.run(
                [sys.executable, str(SCRIPT_PATH), str(fake_pdf), "--json", "--password-stdin"],
                input="ok",
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(save_run.returncode, 0)
            self.assertTrue(env_csv.exists())
            save_payload = json.loads(save_run.stdout)
            self.assertIsNone(save_payload["backup_file"])

            # Second write creates backup and reports backup_file
            overwrite_run = subprocess.run(
                [sys.executable, str(SCRIPT_PATH), str(fake_pdf), "--json", "--password-stdin"],
                input="ok",
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(overwrite_run.returncode, 0)
            overwrite_payload = json.loads(overwrite_run.stdout)
            expected_bak = env_csv.with_name(env_csv.name + ".bak")
            self.assertEqual(overwrite_payload["backup_file"], str(expected_bak.resolve()))
            self.assertTrue(expected_bak.exists())

            # Exception message is single-line and truncated
            boom = subprocess.run(
                [sys.executable, str(SCRIPT_PATH), str(fake_pdf), "--json", "--password-stdin", "--dry-run"],
                input="BOOM",
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(boom.returncode, 1)
            err = json.loads(boom.stdout)["error"]
            self.assertNotIn("SECOND SECRET LINE", err)
            self.assertIn("RuntimeError", err)
            self.assertLess(len(err), 260)

    def test_cli_missing_pdf_returns_json_error(self):
        proc = subprocess.run(
            [sys.executable, str(SCRIPT_PATH), "/nonexistent/cas.pdf", "--json"],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(proc.returncode, 1)
        payload = json.loads(proc.stdout)
        self.assertFalse(payload["ok"])
        self.assertIn("not found", payload["error"].lower())

    def test_cli_end_to_end_with_mocked_casparser(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            fake_pdf = tmp_path / "sample.pdf"
            fake_pdf.write_bytes(b"%PDF-1.4\n%fake\n")
            out_csv = tmp_path / "holdings.csv"

            mock_mod = tmp_path / "casparser.py"
            mock_mod.write_text(
                """
def read_cas_pdf(path, password):
    if password != "SECRET_PW":
        raise ValueError("Incorrect password")
    return {
        "investor_info": {"PAN": "ABCDE1234F", "email": "hidden@example.com"},
        "folios": [{
            "folio": "99999/01",
            "schemes": [{
                "scheme": "Axis Bluechip Fund - Direct Plan - Growth",
                "isin": "INF846K01DP8",
                "amfi": "120465",
                "close": "42.5000",
                "valuation": {"cost": "2000", "value": "2550", "nav": "60", "date": "2026-12-26"},
            }]
        }]
    }
""",
                encoding="utf-8",
            )

            env = os.environ.copy()
            env["PYTHONPATH"] = str(tmp_path) + (
                os.pathsep + env["PYTHONPATH"] if env.get("PYTHONPATH") else ""
            )

            # Wrong password -> JSON error
            bad = subprocess.run(
                [sys.executable, str(SCRIPT_PATH), str(fake_pdf), "--json", "--password-stdin", "--dry-run"],
                input="WRONG_PW\n",
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(bad.returncode, 1)
            self.assertFalse(json.loads(bad.stdout)["ok"])

            # Dry run -> clean JSON, no CSV written, no PII leaked
            dry = subprocess.run(
                [sys.executable, str(SCRIPT_PATH), str(fake_pdf), "--json", "--password-stdin", "--dry-run", "--output", str(out_csv)],
                input="SECRET_PW\n",
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(dry.returncode, 0)
            dry_json = json.loads(dry.stdout)
            self.assertTrue(dry_json["ok"])
            self.assertTrue(dry_json["dry_run"])
            self.assertIsNone(dry_json["output_file"])
            self.assertFalse(out_csv.exists())
            self.assertNotIn("ABCDE1234F", dry.stdout)
            self.assertNotIn("hidden@example.com", dry.stdout)
            self.assertNotIn("99999/01", dry.stdout)
            self.assertNotIn("SECRET_PW", dry.stdout)

            # Real write -> writes holdings.csv
            save = subprocess.run(
                [sys.executable, str(SCRIPT_PATH), str(fake_pdf), "--json", "--password-stdin", "--output", str(out_csv)],
                input="SECRET_PW",
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(save.returncode, 0)
            self.assertTrue(out_csv.exists())
            self.assertIn("120465,42.5,2000.00,Axis Bluechip Fund - Direct Plan - Growth", out_csv.read_text(encoding="utf-8"))


if __name__ == "__main__":
    unittest.main()
