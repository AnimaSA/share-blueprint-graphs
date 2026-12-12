#!/usr/bin/env python3
"""Post Blueprint graph T3D to a blueprintUE server (blueprintue.com or self-hosted).

    python -I post.py check                  sign in with .blueprintue.json and report
    python -I post.py publish <manifest>     post every manifest entry; print a Markdown table

Config: .blueprintue.json at the root of the git repository that holds the
working directory (keep it out of git); the skill's .blueprintue.example.json
shows the fields. Standard library only. The password is never printed.
"""

import hashlib
import html
import http.cookiejar
import json
import re
import subprocess
import sys
import urllib.parse
import urllib.request
from pathlib import Path

SKILL_ROOT = Path(__file__).resolve().parents[1]
CONFIG_NAME = ".blueprintue.json"
DEFAULTS = {"exposure": "unlisted", "expiration": "never", "ueVersion": "5.8"}
VERSION_REASON = "Head of the change."


def fail(message, code=1):
    print(f"post: {message}", file=sys.stderr)
    sys.exit(code)


def repo_root():
    """The working directory's git repository, wherever the skill is installed."""
    try:
        top = subprocess.run(["git", "rev-parse", "--show-toplevel"], capture_output=True, text=True, check=True).stdout.strip()
    except (OSError, subprocess.CalledProcessError):
        fail(f"{Path.cwd()} is not inside a git repository. Run from the Unreal project's repository.", 2)
    root = Path(top).resolve()
    if root == SKILL_ROOT:
        fail("the working directory is the skill's own repository. Run from the Unreal project's repository.", 2)
    return root


def load_config():
    root = repo_root()
    config_path = root / CONFIG_NAME
    if not config_path.exists():
        example = SKILL_ROOT / ".blueprintue.example.json"
        fail(f"{CONFIG_NAME} is missing at the repository root ({root}). Copy {example} there as "
             f"{CONFIG_NAME}, fill in the server URL, username and password, and keep it out of git.", 2)
    config = {**DEFAULTS, **json.loads(config_path.read_text(encoding="utf-8"))}
    missing = [k for k in ("server", "username", "password") if not str(config.get(k, "")).strip()]
    if missing:
        fail(f"{CONFIG_NAME} lacks {', '.join(missing)}.", 2)
    if config["exposure"] not in ("public", "unlisted", "private"):
        fail(f"exposure must be public, unlisted or private, not {config['exposure']!r}.", 2)
    config["server"] = config["server"].rstrip("/")
    return config


class Server:
    def __init__(self, config):
        self.base = config["server"]
        self.config = config
        self.opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
        self.opener.addheaders = [("User-Agent", "share-blueprint-graphs/1")]

    def get(self, path):
        with self.opener.open(self.base + path, timeout=120) as r:
            return r.geturl(), r.read().decode("utf-8", "replace")

    def post(self, path, fields):
        data = urllib.parse.urlencode(fields).encode()
        request = urllib.request.Request(self.base + path, data=data, headers={
            "Content-Type": "application/x-www-form-urlencoded", "Referer": self.base + path})
        with self.opener.open(request, timeout=300) as r:
            return r.geturl(), r.read().decode("utf-8", "replace")

    @staticmethod
    def hidden(page, name):
        m = re.search(r'name="%s" type="hidden" value="([^"]*)"' % re.escape(name), page)
        return html.unescape(m.group(1)) if m else None

    @staticmethod
    def flashes(page):
        blocks = re.findall(r'<div[^>]*class="[^"]*block__info--(?:error|success)[^"]*"[^>]*>(.*?)</div>', page, re.S)
        return [re.sub(r"\s+", " ", html.unescape(re.sub(r"<[^>]+>", " ", b))).strip()[:300] for b in blocks]

    @staticmethod
    def signed_in(page):
        return "form-logout" in page

    def login(self):
        _, home = self.get("/")
        if self.signed_in(home):
            return home
        _, page = self.post("/", {
            "form-login-input-username": self.config["username"],
            "form-login-input-password": self.config["password"],
            "form-login-hidden-csrf": self.hidden(home, "form-login-hidden-csrf") or "",
            "form-login-submit": "Log in",
        })
        _, home = self.get("/")
        if not self.signed_in(home):
            fail(f"sign-in to {self.base} failed: {self.flashes(page) or 'no message'}", 3)
        return home

    def ue_version(self, home):
        options = re.findall(r'<option value="([^"]+)"', re.search(
            r'<select[^>]*id="form-add_blueprint-select-ue_version".*?</select>', home, re.S).group(0))
        wanted = str(self.config["ueVersion"])
        if wanted in options:
            return wanted
        selected = re.search(r'id="form-add_blueprint-select-ue_version".*?<option value="([^"]+)" selected', home, re.S)
        fallback = selected.group(1) if selected else options[0]
        print(f"post: server has no UE version {wanted}; using {fallback}", file=sys.stderr)
        return fallback

    def create(self, home, title, t3d):
        url, page = self.post("/", {
            "form-add_blueprint-input-title": title,
            "form-add_blueprint-select-exposure": self.config["exposure"],
            "form-add_blueprint-select-expiration": self.config["expiration"],
            "form-add_blueprint-select-ue_version": self.ue_version(home),
            "form-add_blueprint-textarea-blueprint": t3d,
            "form-add_blueprint-hidden-csrf": self.hidden(home, "form-add_blueprint-hidden-csrf") or "",
            "form-add_blueprint-submit": "",
        })
        m = re.search(r"/blueprint/([^/]+)/$", urllib.parse.urlparse(url).path)
        if not m or m.group(1) == "edit":
            fail(f"creating '{title}' failed: {self.flashes(page) or url}", 4)
        return m.group(1)

    def add_version(self, slug, t3d):
        _, edit = self.get(f"/blueprint/{slug}/edit/")
        _, page = self.post(f"/blueprint/{slug}/edit/", {
            "form-add_version-textarea-blueprint": t3d,
            "form-add_version-textarea-reason": VERSION_REASON,
            "form-add_version-hidden-csrf": self.hidden(edit, "form-add_version-hidden-csrf") or "",
            "form-add_version-submit": "",
        })
        messages = self.flashes(page)
        if not any("new version has been published" in m for m in messages):
            fail(f"adding version 2 to {slug} failed: {messages or 'no message'}", 4)


def read_t3d(path):
    text = Path(path).read_text(encoding="utf-8").lstrip("﻿").strip()
    if not text.lower().startswith("begin"):
        fail(f"{path} is not T3D (it must start with 'Begin')", 4)
    return text


def publish(manifest_path):
    config = load_config()
    manifest_path = Path(manifest_path).resolve()
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    ledger_path = manifest_path.parent.parent / "posted.json"
    ledger = json.loads(ledger_path.read_text(encoding="utf-8")) if ledger_path.exists() else {}

    server = Server(config)
    home = None
    rows = []
    for entry in manifest["entries"]:
        name = entry["asset"].rsplit("/", 1)[-1]
        key = hashlib.sha256("|".join([config["server"], config["exposure"], entry.get("baseSha256") or "",
                                       entry["headSha256"]]).encode()).hexdigest()
        if key in ledger:
            links = ledger[key]
        else:
            home = home or server.login()
            if entry["kind"] == "diff":
                slug = server.create(home, f"{name} - {entry['graph']}", read_t3d(entry["baseFile"]))
                server.add_version(slug, read_t3d(entry["headFile"]))
                links = {"view": f"{server.base}/blueprint/{slug}/", "diff": f"{server.base}/blueprint/{slug}/1/diff/2/"}
            else:
                slug = server.create(home, f"{name} - {entry['graph']}", read_t3d(entry["headFile"]))
                links = {"view": f"{server.base}/blueprint/{slug}/"}
            ledger[key] = links
            ledger_path.write_text(json.dumps(ledger, indent=2), encoding="utf-8")
        entry["links"] = links
        rows.append((name, entry["graph"], entry["kind"], links))

    manifest_path.write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    labels = {"diff": "changed", "new": "new Blueprint", "graph-added": "new graph", "visualize": "current"}
    print("| Blueprint | Graph | Change | Link |\n|---|---|---|---|")
    for name, graph, kind, links in rows:
        link = f"[diff]({links['diff']})" if "diff" in links else f"[view]({links['view']})"
        print(f"| `{name}` | {graph} | {labels.get(kind, kind)} | {link} |")
    for note in manifest["notes"]:
        if note["status"].startswith("not a Blueprint"):
            continue
        print(f"| `{note['asset'].rsplit('/', 1)[-1]}` | | {note['status']} | |")
    if config["exposure"] == "private":
        print("\nLinks are private: only the posting blueprintUE account can open them.")


def main():
    if len(sys.argv) >= 2 and sys.argv[1] == "check":
        config = load_config()
        server = Server(config)
        server.ue_version(server.login())
        print(f"signed in to {server.base} as {config['username']}; exposure {config['exposure']}")
    elif len(sys.argv) == 3 and sys.argv[1] == "publish":
        publish(sys.argv[2])
    else:
        fail(__doc__.strip(), 1)


if __name__ == "__main__":
    main()
