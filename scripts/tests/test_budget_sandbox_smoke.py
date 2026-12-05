import argparse
import importlib.util
from pathlib import Path
import unittest
from unittest.mock import patch


spec = importlib.util.spec_from_file_location("budget_sandbox_smoke", Path(__file__).parents[1] / "budget-sandbox-smoke.py")
smoke = importlib.util.module_from_spec(spec)
spec.loader.exec_module(smoke)


class BudgetSandboxSmokeTest(unittest.TestCase):
    def test_refuses_non_loopback_targets_and_production_link_tokens(self):
        for address in ("https://personal-os.tech", "http://localhost:18080", "http://127.0.0.1:18080@elsewhere.test"):
            with self.assertRaises(argparse.ArgumentTypeError):
                smoke.local_base_url(address)
        with patch.object(smoke, "request", side_effect=[{"status": "UP"}, None, {"linkToken": "link-production-test"}]) as request:
            with self.assertRaisesRegex(smoke.SmokeFailure, "not configured for Plaid Sandbox"):
                smoke.run("http://127.0.0.1:18080", "api-token", "client", "secret")
            self.assertEqual(3, request.call_count)

    def test_repeat_sync_keeps_exact_spending_and_detects_duplicate_imports(self):
        for duplicate in (False, True):
            with self.subTest(duplicate=duplicate):
                self.smoke_fixture(duplicate)

    def smoke_fixture(self, duplicate):
        bank = [{"id": name, "amount": amount, "accountId": "checking", "pending": False, "currency": "USD"}
                for name, amount in (("purchase", 60), ("settle", 20))]
        ledger = [{"id": row["id"] + "-entry", "plaidId": row["id"], "amount": row["amount"]} for row in bank]
        ids = iter(("pets", "household"))
        edits = {}
        sync_count = 0

        def respond(base, method, path, *, body=None, token=None, expected=200):
            nonlocal sync_count
            route = path.split("?")[0].removeprefix("/api/budget")
            if route == "/health/ready":
                return {"status": "UP"}
            if route == "/plaid/link-token":
                return {"linkToken": "link-sandbox-test"}
            if route == "/sandbox/public_token/create":
                self.assertEqual(smoke.PLAID_SANDBOX, base)
                return {"public_token": "public-sandbox-test"}
            if route == "/accounts":
                return [{"id": "checking"}] if sync_count else []
            if route == "/plaid/exchange":
                self.assertEqual({"publicToken": "public-sandbox-test"}, body)
                return {"id": "test-item"}
            if route == "/plaid/items/test-item/sync":
                sync_count += 1
                return {"transactionsReady": True}
            if route == "/bank-transactions":
                return {"transactions": bank + [bank[0]] if duplicate and sync_count == 2 else bank}
            if route == "/transactions":
                return {"transactions": ledger}
            if route == "/categories":
                return {"id": next(ids)}
            if route == "/transactions/purchase-entry/split":
                edits["splits"] = [{"excluded": False, **body["parts"][0]}, {"categoryId": None, **body["parts"][1]}]
                return None
            if route == "/transactions/settle-entry/classification":
                edits["settlement"] = body
                return None
            if route == "/transactions/purchase-entry/classification":
                return None
            if route == "/transactions/manual":
                edits["manual"] = {"id": "manual-entry", **body}
                return {"entry": edits["manual"]}
            if route == "/transactions/purchase-entry":
                return {"splits": edits["splits"]}
            if route == "/transactions/settle-entry":
                return {"entry": edits["settlement"]}
            if route == "/transactions/manual-entry":
                return {"entry": edits["manual"]}
            if route == "/summary":
                if not edits:
                    return {"spent": 5}
                return {"spent": 85, "categories": [{"categoryId": "pets", "spent": 30}, {"categoryId": "household", "spent": 50}]}
            self.fail(f"Unexpected request {method} {path}")

        with patch.object(smoke, "request", side_effect=respond):
            if duplicate:
                with self.assertRaisesRegex(smoke.SmokeFailure, "duplicated or changed bank records"):
                    smoke.run("http://127.0.0.1:18080", "api-token", "client", "secret")
            else:
                smoke.run("http://127.0.0.1:18080", "api-token", "client", "secret")
        self.assertEqual(2, sync_count)
