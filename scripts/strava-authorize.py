#!/usr/bin/env python3
"""Authorize one Strava athlete and write private bootstrap files without printing credentials."""

import argparse
import base64
import getpass
import json
import os
from pathlib import Path
import secrets
import urllib.error
import urllib.parse
import urllib.request


REQUIRED_SCOPES = ('read', 'activity:read_all', 'profile:read_all')


def authorization_code(redirect, expected_redirect, expected_state):
    actual = urllib.parse.urlsplit(redirect)
    expected = urllib.parse.urlsplit(expected_redirect)
    if (actual.scheme, actual.netloc, actual.path) != (expected.scheme, expected.netloc, expected.path):
        raise ValueError("The callback URL does not match the selected redirect URI")
    query = urllib.parse.parse_qs(actual.query)
    if query.get("state") != [expected_state]:
        raise ValueError("OAuth state does not match this authorization attempt")
    scopes = query.get("scope", [])
    if len(scopes) != 1 or not set(REQUIRED_SCOPES).issubset(scopes[0].split(",")):
        raise ValueError("Authorize read, activity:read_all and profile:read_all for activities and shoes")
    code = query.get("code", [])
    if len(code) != 1 or not code[0]:
        raise ValueError("The callback URL contains no authorization code")
    return code[0]


def authorized_athlete_id(tokens, expected=None):
    athlete_id = tokens.get("athlete", {}).get("id")
    if type(athlete_id) is not int or athlete_id <= 0:
        raise ValueError("Strava returned no valid athlete ID")
    if expected is not None and athlete_id != expected:
        raise ValueError("The authorized athlete differs from --athlete-id")
    return athlete_id


def private_env(path, values):
    # Never overwrite an existing bootstrap, and never emit credential values.
    for key, value in values.items():
        if not key.replace("_", "").isalnum() or any(c in str(value) for c in "\r\n"):
            raise ValueError("Invalid environment-file entry")
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, "w") as stream:
        stream.writelines(f"{key}={value}\n" for key, value in values.items())


def read_private_env(path):
    values = {}
    for line in path.read_text().splitlines():
        if not line or line.startswith("#"):
            continue
        key, value = line.split("=", 1)
        if key in values:
            raise ValueError("Duplicate environment setting")
        values[key] = value
    return values


def reauthorized_values(existing, client_id, athlete_id, refresh):
    if str(client_id) != existing.get("STRAVA_CLIENT_ID") or str(athlete_id) != existing.get("STRAVA_ATHLETE_ID"):
        raise ValueError("Reauthorization must use the existing client and athlete")
    if not isinstance(refresh, str) or not refresh:
        raise ValueError("Strava returned no refresh token")
    return {**existing, "STRAVA_REFRESH_TOKEN": refresh}


def replace_private_env(path, values):
    temporary = path.with_name(path.name + ".reauthorize-" + secrets.token_hex(6))
    private_env(temporary, values)
    os.replace(temporary, path)

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--client-id", required=True, type=int)
    parser.add_argument("--athlete-id", type=int,
                        help="Optional safety check; otherwise discover the athlete ID from OAuth")
    parser.add_argument("--redirect-uri", default="http://localhost/strava/callback")
    parser.add_argument("--directory", type=Path, default=Path(".local/strava"))
    parser.add_argument("--reauthorize", action="store_true", help="Update an existing sync.env, preserving encryption and API/webhook credentials")
    args = parser.parse_args()
    try:
        if args.client_id <= 0 or (args.athlete_id is not None and args.athlete_id <= 0):
            raise ValueError("Client and athlete IDs must be positive")
        parts = urllib.parse.urlsplit(args.redirect_uri)
        if parts.scheme not in ("https", "http") or not parts.netloc or parts.query or parts.fragment:
            raise ValueError("Select an HTTP(S) redirect URI without a query or fragment")
        existing = None
        if args.reauthorize:
            existing = read_private_env(args.directory / "sync.env")
            if str(args.client_id) != existing.get("STRAVA_CLIENT_ID"):
                raise ValueError("Use the existing Strava client ID")
            if len(base64.b64decode(existing.get("STRAVA_TOKEN_ENCRYPTION_KEY", ""), validate=True)) != 32:
                raise ValueError("The existing encryption key must be valid")
            expected_athlete = int(existing["STRAVA_ATHLETE_ID"])
            if args.athlete_id is not None and args.athlete_id != expected_athlete:
                raise ValueError("Use the existing athlete ID")
        elif args.directory.exists():
            raise ValueError("Select a new private output directory, or use --reauthorize for the existing account")
        state = secrets.token_urlsafe(32)
        url = "https://www.strava.com/oauth/authorize?" + urllib.parse.urlencode({
            "client_id": args.client_id, "redirect_uri": args.redirect_uri, "response_type": "code",
            "approval_prompt": "force", "scope": ",".join(REQUIRED_SCOPES), "state": state,
        })
        client_secret = existing["STRAVA_CLIENT_SECRET"] if existing else getpass.getpass("Strava client secret: ")
        print("Open this URL and authorize your account:\n" + url)
        print("The localhost page may fail to load. Copy its complete URL after authorization.")
        redirect = getpass.getpass("Complete callback URL (hidden): ")
        code = authorization_code(redirect, args.redirect_uri, state)
        request = urllib.request.Request("https://www.strava.com/oauth/token",
                data=urllib.parse.urlencode({"client_id": args.client_id, "client_secret": client_secret,
                    "code": code, "grant_type": "authorization_code"}).encode(),
                headers={"Content-Type": "application/x-www-form-urlencoded"})
        with urllib.request.urlopen(request, timeout=30) as response:
            tokens = json.load(response)
        athlete_id = authorized_athlete_id(tokens, expected_athlete if existing else args.athlete_id)
        refresh = tokens.get("refresh_token")
        if not isinstance(refresh, str) or not refresh:
            raise ValueError("Strava returned no refresh token")
        if existing:
            replace_private_env(args.directory / "sync.env", reauthorized_values(existing, args.client_id, athlete_id, refresh))
            print("Updated sync.env. The encryption key and api.env are unchanged.")
            print("Follow the reauthorization steps in docs/strava.md to install it and reset persisted credentials before syncing.")
            return
        args.directory.mkdir(parents=True, mode=0o700)
        private_env(args.directory / "sync.env", {
            "STRAVA_ATHLETE_ID": athlete_id, "STRAVA_CLIENT_ID": args.client_id,
            "STRAVA_CLIENT_SECRET": client_secret, "STRAVA_REFRESH_TOKEN": refresh,
            "STRAVA_TOKEN_ENCRYPTION_KEY": base64.b64encode(secrets.token_bytes(32)).decode(),
        })
        private_env(args.directory / "api.env", {
            "STRAVA_READ_TOKEN": secrets.token_urlsafe(32), "STRAVA_WEBHOOK_TOKEN": secrets.token_urlsafe(32),
        })
        print(f"Authorized athlete ID: {athlete_id}")
        print(f"Wrote private sync.env and api.env in {args.directory}. See docs/strava.md for installation.")
    except (ValueError, OSError, urllib.error.URLError, KeyError):
        # urllib exceptions can contain request context; never print their bodies or secrets.
        parser.exit(1, "Authorization failed. Check the callback state/scopes, athlete ID, output directory and Strava app settings.\n")


if __name__ == "__main__":
    main()
