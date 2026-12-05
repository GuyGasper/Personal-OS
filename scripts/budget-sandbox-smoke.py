#!/usr/bin/env python3
"""Exercise the deployed budgeting API with synthetic Plaid Sandbox data."""

import argparse
from datetime import datetime, timedelta, timezone
from decimal import Decimal
import json
import os
import sys
import time
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener
from uuid import uuid4


PLAID_SANDBOX = "https://sandbox.plaid.com"
INSTITUTION = "ins_109508"  # First Platypus Bank
PAGE_SIZE = 200


class SmokeFailure(Exception):
    pass


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def request(base_url, method, path, *, body=None, token=None, expected=200):
    headers = {"Accept": "application/json"}
    if token:
        headers["Authorization"] = "Bearer " + token
    if body is not None:
        headers["Content-Type"] = "application/json"
        body = json.dumps(body).encode()
    try:
        with build_opener(ProxyHandler({}), NoRedirect()).open(Request(base_url + path, body, headers, method=method), timeout=180) as response:
            status, payload = response.status, response.read()
    except HTTPError as error:
        status, payload = error.code, b""
        error.close()
    except (URLError, OSError, ValueError):
        raise SmokeFailure(f"{method} {path} could not reach its endpoint") from None
    if status != expected:
        raise SmokeFailure(f"{method} {path} returned HTTP {status}; expected {expected}")
    if payload:
        try:
            return json.loads(payload, parse_float=Decimal)
        except ValueError:
            raise SmokeFailure(f"{method} {path} returned invalid JSON") from None
    return None


def local_base_url(value):
    try:
        url = urlsplit(value)
        if (url.scheme == "http" and url.hostname == "127.0.0.1" and url.port
                and url.username is None and url.password is None and url.path in ("", "/")
                and not url.query and not url.fragment):
            return f"http://127.0.0.1:{url.port}"
    except ValueError:
        pass
    raise argparse.ArgumentTypeError("Use a loopback kubectl port-forward URL, such as http://127.0.0.1:18080")


def require(condition, message):
    if not condition:
        raise SmokeFailure(message)


def sandbox_item(client_id, secret, date, names):
    config = {"override_accounts": [{"type": "depository", "subtype": "checking", "starting_balance": 200,
               "currency": "USD", "transactions": [
                   {"date_transacted": date, "date_posted": date, "amount": amount, "currency": "USD", "description": name}
                   for name, amount in names.items()
               ]}]}
    result = request(PLAID_SANDBOX, "POST", "/sandbox/public_token/create", body={
        "client_id": client_id, "secret": secret, "institution_id": INSTITUTION, "initial_products": ["transactions"],
        "options": {"override_username": "user_custom", "override_password": json.dumps(config)},
    })
    public_token = result.get("public_token", "")
    require(public_token.startswith("public-sandbox-"), "Plaid did not return a Sandbox public token")
    return public_token


def transactions(api, endpoint, month):
    rows = []
    for offset in range(0, 20_000, PAGE_SIZE):
        query = urlencode({"month": month, "limit": PAGE_SIZE, "offset": offset})
        page = api("GET", f"/{endpoint}?{query}")["transactions"]
        rows.extend(page)
        if len(page) < PAGE_SIZE:
            return rows
    raise SmokeFailure("Too many rows for an isolated Sandbox ledger")


def fixture_bank_rows(api, month, account_id):
    return [row for row in transactions(api, "bank-transactions", month) if row["accountId"] == account_id]


def run(base_url, api_token, client_id, secret):
    def api(method, path, *, body=None, expected=200):
        return request(base_url, method, "/api/budget" + path, body=body, token=api_token, expected=expected)

    require(request(base_url, "GET", "/health/ready")["status"] == "UP", "Sandbox API is not ready")
    request(base_url, "GET", "/api/budget/accounts", expected=401)
    link = api("POST", "/plaid/link-token")["linkToken"]
    require(link.startswith("link-sandbox-"), "The API is not configured for Plaid Sandbox; stopping before any ledger writes")

    # Yesterday UTC is already posted, and deriving the month from it works on the first day of a month.
    date = (datetime.now(timezone.utc).date() - timedelta(days=1)).isoformat()
    month = date[:7]
    label = uuid4().hex[:12]
    pet, settlement = f"Smoke {label} Pet Food", f"Smoke {label} Settlement"
    names = {pet: 60, settlement: 20}
    summary_path = f"/summary?month={month}&currency=USD"
    baseline = api("GET", summary_path)["spent"]
    existing_accounts = {row["id"] for row in api("GET", "/accounts")}
    item = api("POST", "/plaid/exchange", body={"publicToken": sandbox_item(client_id, secret, date, names)})["id"]
    sync_path = f"/plaid/items/{quote(item, safe='')}/sync"
    deadline = time.monotonic() + 90
    while True:
        sync = api("POST", sync_path)
        new_accounts = {row["id"] for row in api("GET", "/accounts")} - existing_accounts
        require(len(new_accounts) <= 1, "Expected one new account; run with no other Sandbox imports in progress")
        if sync["transactionsReady"] and new_accounts:
            account_id = new_accounts.pop()
            bank = fixture_bank_rows(api, month, account_id)
            if len(bank) >= 2:
                break
        require(time.monotonic() < deadline, "Timed out waiting for both posted Sandbox transactions")
        time.sleep(3)

    require(len(bank) == 2 and {row["amount"] for row in bank} == {60, 20}
            and all(not row["pending"] and row["currency"] == "USD" for row in bank),
            "Expected exactly one posted $60 purchase and one posted $20 settlement")
    bank_ids = {row["id"] for row in bank}
    ledger = [row for row in transactions(api, "transactions", month) if row["plaidId"] in bank_ids]
    require(len(ledger) == 2 and {row["plaidId"] for row in ledger} == bank_ids,
            "Expected one ledger entry for each imported bank transaction")
    by_amount = {row["amount"]: row["id"] for row in ledger}

    pets = api("POST", "/categories", body={"name": f"Smoke {label} Pets"}, expected=201)["id"]
    household = api("POST", "/categories", body={"name": f"Smoke {label} Household"}, expected=201)["id"]
    purchase_path = f"/transactions/{by_amount[60]}"
    settlement_path = f"/transactions/{by_amount[20]}"
    api("PUT", purchase_path + "/classification", body={"treatment": "PERSONAL"}, expected=204)
    api("PUT", purchase_path + "/split", body={"parts": [{"amount": 30, "categoryId": pets},
                                                        {"amount": 30, "excluded": True}]}, expected=204)
    api("PUT", settlement_path + "/classification", body={"treatment": "SETTLEMENT"}, expected=204)
    manual = api("POST", "/transactions/manual", body={"date": date, "name": f"Smoke {label} Supplies", "currency": "USD",
                                                       "amount": 50, "categoryId": household}, expected=201)["entry"]

    def check_spending():
        summary = api("GET", summary_path)
        by_category = {row["categoryId"]: row["spent"] for row in summary["categories"]}
        require(summary["spent"] - baseline == 80 and by_category.get(pets) == 30 and by_category.get(household) == 50,
                "Expected $80 in new personal spending ($30 Pets and $50 Household)")

    check_spending()
    require(api("POST", sync_path)["transactionsReady"], "Repeat sync did not have transaction data")
    after = fixture_bank_rows(api, month, account_id)
    require(len(after) == 2 and after == bank, "Repeat sync duplicated or changed bank records")
    after_ledger = [row for row in transactions(api, "transactions", month) if row["plaidId"] in bank_ids]
    require(len(after_ledger) == 2 and {row["id"] for row in after_ledger} == set(by_amount.values()),
            "Repeat sync duplicated or replaced the ledger entries")
    require(api("GET", purchase_path)["splits"] == [
                {"amount": 30, "categoryId": pets, "excluded": False},
                {"amount": 30, "categoryId": None, "excluded": True}], "Repeat sync changed the saved split")
    require(api("GET", settlement_path)["entry"]["treatment"] == "SETTLEMENT", "Repeat sync changed the settlement")
    require(api("GET", f"/transactions/{manual['id']}")["entry"] == manual, "Repeat sync changed the manual expense")
    check_spending()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base-url", type=local_base_url, default="http://127.0.0.1:18080")
    args = parser.parse_args()
    values = [os.environ.get(key) for key in ("BUDGET_API_TOKEN", "PLAID_CLIENT_ID", "PLAID_SECRET")]
    if not all(values):
        parser.error("Set BUDGET_API_TOKEN, PLAID_CLIENT_ID, and PLAID_SECRET in the environment")
    try:
        run(args.base_url, *values)
    except SmokeFailure as error:
        print(f"Sandbox smoke check failed: {error}", file=sys.stderr)
        return 1
    except (AttributeError, KeyError, TypeError, ValueError):
        print("Sandbox smoke check failed: unexpected response shape", file=sys.stderr)
        return 1
    print("Sandbox smoke check passed: $80 personal spending, both original bank records, no duplicates after resync.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
