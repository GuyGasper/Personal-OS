#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

docker compose up --no-build -d
python3 - "$(docker compose port frontend 8080)" "$(docker compose port personal-os-api 8080)" <<'PY'
import http.client, json, re, sys, time
import urllib.parse
import urllib.error
import urllib.request

frontend, api = ["http://" + address for address in sys.argv[1:]]

def get(url):
    with urllib.request.urlopen(url, timeout=5) as response:
        return response.read(), response.headers

deadline = time.monotonic() + 120
while True:
    try:
        for path in ["/health/live", "/health/ready"]:
            body, _ = get(api + path)
            assert json.loads(body)["status"] == "UP"
        body, _ = get(frontend + "/api/status")
        status = json.loads(body)
        assert status["service"] == "Personal OS API" and status["status"] == "UP"
        break
    except (OSError, ValueError, AssertionError) as error:
        if time.monotonic() >= deadline:
            raise SystemExit(f"Containers did not become healthy: {error}") from error
        time.sleep(2)

body, _ = get(frontend + "/healthz")
assert body.strip() == b"ok"
html, _ = get(frontend + "/")
assert b'<div id="root">' in html
route, _ = get(frontend + "/workspace")
assert route == html, "Client routes must serve the React entry document"

def request_frontend(path, host):
    connection = http.client.HTTPConnection(urllib.parse.urlsplit(frontend).netloc, timeout=5)
    try:
        connection.request("GET", path, headers={"Host": host})
        response = connection.getresponse()
        return response.status, response.headers, response.read()
    finally:
        connection.close()

callback = "/budgeting/plaid/callback?oauth_state_id=test-only"
for path in ("/budgeting", "/budgeting/", callback):
    status, headers, _ = request_frontend(path, "www.personal-os.tech")
    assert status == 308 and headers["Location"] == "https://personal-os.tech" + path, (path, status)
    status, headers, page = request_frontend(path, "personal-os.tech")
    assert status == 200 and page == html, (path, status)
    if path == callback:
        assert headers["Referrer-Policy"] == "origin"
assert request_frontend("/running", "www.personal-os.tech")[0] == 200

asset = re.search(rb'src="(/assets/[^"]+\.js)"', html)
assert asset, "No built JavaScript asset found"
asset_body, headers = get(frontend + asset.group(1).decode())
assert asset_body and "javascript" in headers.get("Content-Type", ""), "Asset must be served as JavaScript"
try:
    get(frontend + "/api/missing")
except urllib.error.HTTPError as error:
    assert error.code == 404, error.code
else:
    raise AssertionError("Unknown API routes must return 404 rather than SPA HTML")
print("Containers passed: live/ready probes, Nginx health, API proxy, built asset, SPA routes, Budgeting redirects, and API 404")
PY
