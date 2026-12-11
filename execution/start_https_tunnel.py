#!/usr/bin/env python3
"""Start Motion Arcade behind an HTTPS ngrok tunnel so phones on LTE or Wi-Fi
can scan the host QR code over a secure context (https:// and wss://).
"""

from __future__ import annotations

import json
import os
import shutil
import signal
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Optional

ROOT_DIR = Path(__file__).resolve().parent.parent
REQUIRED_ARTIFACTS = [
    ROOT_DIR / "apps" / "relay" / "dist" / "index.js",
    ROOT_DIR / "apps" / "host" / "dist" / "index.html",
    ROOT_DIR / "apps" / "controller" / "dist" / "index.html",
]


def ensure_built() -> None:
    """Build workspaces if production dist artifacts are missing."""
    if all(path.is_file() for path in REQUIRED_ARTIFACTS):
        return
    print("[start_https_tunnel] Build artifacts missing; running npm run build...")
    subprocess.run(["npm", "run", "build"], cwd=ROOT_DIR, check=True)


def wait_for_ngrok_url(
    proc: subprocess.Popen[str], timeout_sec: float = 20.0
) -> Optional[str]:
    """Read structured ngrok stdout logs until the public https:// URL appears."""
    found_url: dict[str, Optional[str]] = {"value": None}
    auth_error: dict[str, Optional[str]] = {"value": None}
    done = threading.Event()

    def reader() -> None:
        assert proc.stdout is not None
        for raw_line in proc.stdout:
            line = raw_line.strip()
            if not line:
                continue
            try:
                event = json.loads(line)
            except json.JSONDecodeError:
                continue
            url = event.get("url")
            if isinstance(url, str) and url.startswith("https://"):
                found_url["value"] = url.rstrip("/")
                done.set()
                return
            err = event.get("err") or event.get("msg")
            if isinstance(err, str) and (
                "authtoken" in err.lower() or "err_ngrok" in err.lower()
            ):
                auth_error["value"] = err
                done.set()
                return

    thread = threading.Thread(target=reader, daemon=True)
    thread.start()
    done.wait(timeout=timeout_sec)

    if auth_error["value"]:
        raise RuntimeError(
            f"ngrok failed to start: {auth_error['value']}\n"
            "Configure ngrok with `ngrok config add-authtoken <TOKEN>`, or run "
            "`PUBLIC_ORIGIN=https://<your-domain> TRUST_PROXY=1 npm start`."
        )
    return found_url["value"]


def main() -> int:
    port = os.environ.get("PORT", "3000")
    ngrok_bin = shutil.which("ngrok")
    if not ngrok_bin:
        print(
            "Error: `ngrok` was not found on PATH.\n"
            "Install ngrok or expose port 3000 with any HTTPS tunnel and run:\n"
            f"  PUBLIC_ORIGIN=https://<your-tunnel-host> TRUST_PROXY=1 PORT={port} npm start",
            file=sys.stderr,
        )
        return 1

    ensure_built()

    print(f"[start_https_tunnel] Starting ngrok HTTPS tunnel for port {port}...")
    ngrok_proc = subprocess.Popen(
        [ngrok_bin, "http", str(port), "--log=stdout", "--log-format=json"],
        cwd=ROOT_DIR,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        bufsize=1,
    )

    relay_proc: Optional[subprocess.Popen[str]] = None

    def cleanup(_signum: int = 0, _frame: object = None) -> None:
        for child in (relay_proc, ngrok_proc):
            if child and child.poll() is None:
                child.terminate()
        for child in (relay_proc, ngrok_proc):
            if child and child.poll() is None:
                try:
                    child.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    child.kill()

    signal.signal(signal.SIGINT, cleanup)
    signal.signal(signal.SIGTERM, cleanup)

    try:
        public_origin = wait_for_ngrok_url(ngrok_proc)
        if not public_origin:
            raise RuntimeError(
                "Timed out waiting for ngrok HTTPS URL. Check `ngrok http 3000` output."
            )

        print(f"[start_https_tunnel] Tunnel ready: {public_origin}")
        env = os.environ.copy()
        env["PORT"] = str(port)
        env["PUBLIC_ORIGIN"] = public_origin
        env["TRUST_PROXY"] = "1"

        relay_proc = subprocess.Popen(
            ["node", "apps/relay/dist/index.js"],
            cwd=ROOT_DIR,
            env=env,
        )
        print(f"[start_https_tunnel] Open Host UI: {public_origin}/")
        print(f"[start_https_tunnel] Local Host UI (QR uses HTTPS): http://localhost:{port}/")

        while True:
            relay_rc = relay_proc.poll()
            ngrok_rc = ngrok_proc.poll()
            if relay_rc is not None:
                return relay_rc
            if ngrok_rc is not None:
                print("[start_https_tunnel] ngrok exited unexpectedly.", file=sys.stderr)
                return ngrok_rc or 1
            time.sleep(0.5)
    except Exception as exc:
        print(f"[start_https_tunnel] {exc}", file=sys.stderr)
        return 1
    finally:
        cleanup()


if __name__ == "__main__":
    raise SystemExit(main())
