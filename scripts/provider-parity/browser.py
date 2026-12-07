#!/usr/bin/env python3
"""Isolated Chromium regression checks for Codex and Devin.

Run after npm build. Install Playwright and its Chromium runtime in the test
environment. The server receives a synthetic account home and loopback provider.
"""

import base64
import contextlib
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import re
import secrets
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
from urllib.request import urlopen

from playwright.sync_api import expect, sync_playwright

REPO = Path(__file__).resolve().parents[2]
APP_DIR = Path(os.environ.get("CLOUDUI_PARITY_APP_DIR", REPO)).resolve()
FIXTURES = Path(__file__).resolve().parent / "fixtures"
PROJECT_ID = "8b673a12-218a-4dd7-bd2d-b5455b8ed410"
PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2HcAAAAASUVORK5CYII="


def spare_port():
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        return listener.getsockname()[1]


def wait_for(condition, timeout=25, pause=time.sleep):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if condition():
            return
        pause(0.1)
    raise AssertionError("Timed out waiting for the isolated fixture")


def response_ok(url):
    try:
        with urlopen(url, timeout=0.5) as result:
            return result.status == 200
    except OSError:
        return False


def write_fixtures(root, vendor_port):
    for folder in [
        "home",
        "codex",
        "devin-account/devin/cli",
        "fixtures",
        "project/docs/Встреча с командой",
    ]:
        (root / folder).mkdir(parents=True)
    docs = root / "project/docs"
    (docs / "notes.md").write_text("# Section\n\nTest document\n", encoding="utf-8")
    (docs / "Встреча с командой/transcript.md").write_text(
        "# Встреча\n\nTest transcript\n", encoding="utf-8"
    )
    (docs / "image.png").write_bytes(base64.b64decode(PNG))
    (docs / "report.pdf").write_bytes(b"%PDF-1.0\n%%EOF\n")
    now = datetime.now(timezone.utc)
    claims = {
        "email": "codex@fixture.invalid",
        "sub": "fixture",
        "exp": int((now + timedelta(days=1)).timestamp()),
        "https://api.openai.com/auth": {
            "chatgpt_account_id": "acceptance-account",
            "chatgpt_plan_type": "self_serve_business_prolite",
            "chatgpt_user_id": "isolated-user",
        },
    }
    encoded = base64.urlsafe_b64encode(json.dumps(claims).encode()).decode().rstrip("=")
    synthetic_token = f"eyJhbGciOiJub25lIn0.{encoded}.fixture"
    (root / "codex/auth.json").write_text(
        json.dumps(
            {
                "auth_mode": "chatgpt",
                "OPENAI_API_KEY": None,
                "last_refresh": now.isoformat(),
                "tokens": {
                    "id_token": synthetic_token,
                    "access_token": synthetic_token,
                    "refresh_token": "fixture-only",
                    "account_id": "acceptance-account",
                },
            }
        ),
        encoding="utf-8",
    )
    (root / "codex/config.toml").write_text(
        f"""
chatgpt_base_url = "http://127.0.0.1:{vendor_port}/backend-api/"
model = "gpt-6.2-sol"
model_provider = "fixture"
[model_providers.fixture]
name = "Browser fixture"
base_url = "http://127.0.0.1:{vendor_port}/v1"
wire_api = "responses"
requires_openai_auth = true
supports_websockets = false
""",
        encoding="utf-8",
    )
    (root / "devin-account/devin/credentials.toml").write_text(
        f"""
windsurf_api_key = "fixture-only"
api_server_url = "http://127.0.0.1:{vendor_port}"
""",
        encoding="utf-8",
    )


def seed(root):
    token, guest_token = secrets.token_hex(24), secrets.token_hex(24)
    with sqlite3.connect(root / "auth.db") as db:
        db.executemany(
            "INSERT INTO users(id,username,password_hash,login_token,has_completed_onboarding) VALUES(?,?,?,?,1)",
            [
                (1, "Provider QA", "fixture-only", token),
                (2, "Provider QA guest", "fixture-only", guest_token),
            ],
        )
        db.execute(
            """INSERT INTO projects(project_id,project_path,custom_project_name,isStarred,created_by_user_id)
                   VALUES(?,?,?,1,1)""",
            (PROJECT_ID, str(root / "project"), "QA workspace"),
        )
        db.execute(
            """INSERT INTO devin_connections(id,name,priority,xdg_data_home,enabled,health_status,account_email)
                   VALUES(21,'Devin QA',21,?,1,'ok','devin@fixture.invalid')""",
            (str(root / "devin-account"),),
        )
    return token, guest_token


def stop(process):
    if process.poll() is None:
        process.terminate()
        try:
            process.wait(timeout=8)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(timeout=4)


def application_checks(page, provider, root, evidence, restart):
    # A stored Claude email can remain after uninstall. It must never create
    # an account row or a Usage action in the provider picker.
    page.route(
        "**/api/user/owner-account-info",
        lambda route: route.fulfill(
            json={"email": "retired-claude@fixture.invalid", "secondServerLabel": None}
        ),
    )
    with page.expect_response("**/api/user/owner-account-info") as legacy_info:
        page.reload()
    assert legacy_info.value.json()["email"] == "retired-claude@fixture.invalid"
    page.get_by_role("button", name="Аккаунты", exact=True).click()
    accounts = page.get_by_role("dialog", name="Аккаунты AI-провайдеров")
    expect(accounts.get_by_text("Claude", exact=True)).to_have_count(0)
    expect(
        accounts.get_by_text("retired-claude@fixture.invalid", exact=True)
    ).to_have_count(0)
    accounts.locator("li").filter(has_text=provider).first.get_by_role(
        "button"
    ).first.click()
    page.get_by_role("button", name="Новый чат", exact=True).first.click()

    with page.expect_file_chooser() as upload:
        page.get_by_role("button", name="Прикрепить файлы").click()
    upload.value.set_files(root / "project/docs/image.png")
    page.locator("textarea:visible").last.fill("Изображение QA")
    page.get_by_role("button", name="Отправить", exact=True).click()
    expect(page.get_by_text("Готов результат.", exact=True).first).to_be_visible(
        timeout=30_000
    )
    page.reload()
    expect(
        page.locator("[data-user-request]").filter(has_text="Изображение QA")
    ).to_have_count(1, timeout=20_000)
    assert "<image name=" not in page.locator("body").inner_text()
    page.get_by_role("button", name="Usage", exact=True).click()
    usage = page.get_by_role("dialog", name="Usage аккаунта")
    expect(usage.get_by_text("Недельный лимит", exact=True)).to_be_visible(
        timeout=15_000
    )
    page.keyboard.press("Escape")

    with page.expect_download(timeout=10_000) as download:
        page.get_by_text("Скачать отчёт", exact=True).last.click()
    assert download.value.path().read_bytes().startswith(b"%PDF")
    page.screenshot(path=evidence / f"{provider}-attachment.png")

    page.route(
        re.compile(r"/file-tree/projects/[^/]+/files\?respectGitignore=true"),
        lambda route: route.fulfill(status=413, body="{}"),
    )
    with page.expect_response(
        lambda reply: "/file?" in reply.url, timeout=15_000
    ) as response:
        page.get_by_role("link", name="Кириллический источник").last.click()
    assert response.value.status == 200
    expect(page.locator(".cm-editor").last).to_be_visible()
    expect(page.locator(".cm-activeLine").last).to_contain_text("Test transcript")
    page.screenshot(path=evidence / f"{provider}-file.png")
    page.reload()

    def fail_read(route):
        if route.request.method == "GET" and "notes.md" in route.request.url:
            route.fulfill(status=503, body="{}")
        else:
            route.continue_()

    reads = re.compile(r"/file-tree/projects/[^/]+/file(?:\?|$)")
    page.route(reads, fail_read)
    tracked = root / "project/docs/notes.md"
    original = tracked.read_bytes()
    writes = []
    page.on(
        "request",
        lambda request: (
            writes.append(request.url)
            if request.method == "PUT" and "/file-tree/" in request.url
            else None
        ),
    )
    page.get_by_role("link", name="Локальный текст").last.click()
    expect(page.get_by_text("Не удалось открыть файл.", exact=True)).to_be_visible()
    page.keyboard.press("Control+s")
    page.wait_for_timeout(450)
    assert not writes and tracked.read_bytes() == original
    page.screenshot(path=evidence / f"{provider}-read-error.png")
    page.unroute(reads, fail_read)

    # Deliver the same first prompt through both the live and recovery paths.
    # Drop the queued prompt's ACK, then replay it on the replacement socket.
    wire = {"duplicates": []}
    release_hold = root / "fixtures/release-hold"
    release_hold.unlink(missing_ok=True)
    cancelled_prompt = "Убрать ожидающее QA"

    def trace_socket(socket):
        server = socket.connect_to_server()
        wire["server"] = server

        def outgoing(raw):
            message = json.loads(raw)
            if message.get("type") == "chat.send":
                if message.get("content") == "[HOLD] Проверка подхвата" and "first" not in wire:
                    wire["first"] = message
                    recovery = json.dumps({**message, "recoverPendingFirstMessage": True})
                    server.send(recovery if provider == "Devin" else raw)
                    server.send(raw if provider == "Devin" else recovery)
                    return
                if message.get("content") == cancelled_prompt:
                    wire["queued"] = message
            server.send(raw)

        def incoming(raw):
            message = json.loads(raw)
            if message.get("kind") == "chat_send_ack":
                queued = wire.get("queued")
                if queued and message.get("clientMessageId") == queued["clientMessageId"]:
                    if message.get("duplicate"):
                        wire["duplicates"].append(message)
                    else:
                        return
            socket.send(raw)

        socket.on_message(outgoing)
        server.on_message(incoming)

    page.route_web_socket(re.compile(r"/ws(?:\?|$)"), trace_socket)
    page.reload()

    previous_url = page.url
    page.get_by_role("button", name="Новый чат", exact=True).first.click()
    page.wait_for_function("(previous) => location.href !== previous", arg=previous_url)
    composer = page.locator("textarea:visible").last
    expect(composer).to_have_value("")
    composer.fill("[HOLD] Проверка подхвата")
    expect(composer).to_have_value("[HOLD] Проверка подхвата")
    page.get_by_role("button", name="Отправить", exact=True).click()
    page.wait_for_url(re.compile("/session/"))
    session = page.url.rsplit("/", 1)[-1]

    def outcome():
        with sqlite3.connect(root / "auth.db", timeout=5) as db:
            return db.execute(
                "SELECT status,prompt_anchored FROM chat_runs WHERE session_id=? ORDER BY started_at DESC LIMIT 1",
                (session,),
            ).fetchone()

    wait_for(lambda: outcome() == ("running", 1), pause=lambda seconds: page.wait_for_timeout(seconds * 1000))
    composer.fill(cancelled_prompt)
    page.get_by_role("button", name="Поставить в очередь", exact=True).click()
    remove = page.get_by_role("button", name="Удалить из очереди", exact=True)
    expect(remove).to_have_count(1)
    assert wire["first"]["clientMessageId"] != wire["queued"]["clientMessageId"]
    expect(page.get_by_text(cancelled_prompt, exact=True).last).to_be_visible()
    assert page.evaluate("""(id) => !JSON.parse(localStorage.getItem('chat_send_outbox_v1') || '[]')
        .some((entry) => entry.id === id)""", wire["queued"]["clientMessageId"])
    remove.click()
    expect(remove).to_have_count(0)
    restart(forget_send_cache=True)
    release_hold.touch()
    wait_for(lambda: outcome() == ("completed", 1), pause=lambda seconds: page.wait_for_timeout(seconds * 1000))
    page.reload()
    page.get_by_role("button", name="Отправить", exact=True).wait_for()
    wire["server"].send(json.dumps(wire["queued"]))
    wait_for(lambda: wire["duplicates"], timeout=10, pause=lambda seconds: page.wait_for_timeout(seconds * 1000))
    expect(remove).to_have_count(0)
    expect(page.get_by_text(cancelled_prompt, exact=True)).to_have_count(0)
    with sqlite3.connect(root / "auth.db", timeout=5) as db:
        assert db.execute("SELECT count(*) FROM chat_runs WHERE session_id=?", (session,)).fetchone() == (1,)
        assert db.execute("""
            SELECT content, json_extract(payload_json, '$.cancelled')
            FROM chat_messages WHERE session_id=? AND kind='user' ORDER BY timestamp
        """, (session,)).fetchall() == [("[HOLD] Проверка подхвата", None), (cancelled_prompt, 1)]
    expect(page.get_by_text("Готов результат.", exact=True)).to_have_count(
        1, timeout=20_000
    )
    expect(page.get_by_text("Ход прерван", exact=False)).to_have_count(0)
    page.screenshot(path=evidence / f"{provider}-restart.png")

    return session


def check_guest_workspace(browser, base_url, guest_token, sessions):
    context = browser.new_context(locale="ru-RU")
    page = context.new_page()
    page.goto(f"{base_url}/enter/{guest_token}")
    page.wait_for_function("!!localStorage.getItem('auth-token')")
    bearer = page.evaluate("localStorage.getItem('auth-token')")
    headers = {"Authorization": f"Bearer {bearer}"}
    for session in sessions:
        response = page.request.get(
            f"{base_url}/api/providers/sessions/{session}", headers=headers
        )
        assert response.status in (403, 404), response.status
    file_response = page.request.get(
        f"{base_url}/api/file-tree/projects/{PROJECT_ID}/file?filePath=docs%2Fnotes.md",
        headers=headers,
    )
    assert file_response.status == 404, file_response.status
    context.close()
    print(
        "Workspace scope: guest rejected by the session and file endpoints", flush=True
    )


def main():
    output = Path(
        os.environ.get("CLOUDUI_PARITY_EVIDENCE", "provider-parity-evidence")
    ).resolve()
    output.mkdir(parents=True, exist_ok=True)
    with (
        tempfile.TemporaryDirectory(prefix="cloudui-parity-") as temporary,
        contextlib.ExitStack() as stack,
    ):
        root = Path(temporary)
        port, vendor_port = spare_port(), spare_port()
        while vendor_port == port:
            vendor_port = spare_port()
        write_fixtures(root, vendor_port)
        base_url = f"http://127.0.0.1:{port}"
        env = {
            "PATH": os.environ["PATH"],
            "HOME": str(root / "home"),
            "NODE_ENV": "production",
            "HOST": "127.0.0.1",
            "SERVER_PORT": str(port),
            "OPEN_REGISTRATION": "true",
            "PLATFORM_OWNER_WEB_USER_IDS": "1",
            "DATABASE_PATH": str(root / "auth.db"),
            "CLOUDCLI_LIVE_RUNS_DIR": str(root / "live"),
            "CLOUDCLI_DEVIN_RUNS_DIR": str(root / "devin-runs"),
            "CODEX_HOME": str(root / "codex"),
            "DEVIN_CLI_PATH": str(FIXTURES / "devin_fixture.py"),
            "CHAT_GROUP_CLASSIFIER": "off",
            "CLOUDUI_PARITY_FIXTURE_ROOT": str(root),
            "CLOUDUI_PARITY_VENDOR_PORT": str(vendor_port),
        }
        if os.environ.get("CLOUDUI_CODEX_TRANSPORT") == "app-server":
            env["CLOUDUI_CODEX_TRANSPORT"] = "app-server"
        log = stack.enter_context((output / "stand.log").open("w", encoding="utf-8"))
        vendor = subprocess.Popen(
            [sys.executable, str(FIXTURES / "vendor_http.py")],
            env=env,
            stdout=log,
            stderr=log,
        )
        stack.callback(stop, vendor)
        wait_for(lambda: response_ok(f"http://127.0.0.1:{vendor_port}/health"))
        server = None

        def restart(forget_send_cache=False):
            nonlocal server
            if server:
                stop(server)
            if forget_send_cache:
                (root / "chat-send-ledger.json").unlink(missing_ok=True)
            server = subprocess.Popen(
                ["node", "dist-server/server/index.js"],
                cwd=APP_DIR,
                env=env,
                stdout=log,
                stderr=log,
            )
            stack.callback(stop, server)
            wait_for(lambda: response_ok(f"{base_url}/health"))

        restart()
        token, guest_token = seed(root)
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch()
            sessions = []
            for provider in ("Codex", "Devin"):
                context = browser.new_context(
                    locale="ru-RU", viewport={"width": 1440, "height": 900}
                )
                page = context.new_page()
                page.goto(f"{base_url}/enter/{token}")
                page.wait_for_function("!!localStorage.getItem('auth-token')")
                try:
                    sessions.append(
                        application_checks(page, provider, root, output, restart)
                    )
                except Exception:
                    page.screenshot(path=output / f"{provider}-failure.png")
                    for log_file in (root / "live").glob("*.events.jsonl"):
                        rows = [
                            json.loads(line)
                            for line in log_file.read_text().splitlines()
                        ]
                        types = [
                            {
                                k: row.get(k)
                                for k in (
                                    "type",
                                    "exitCode",
                                    "aborted",
                                    "message",
                                    "item",
                                    "error",
                                )
                            }
                            for row in rows
                        ]
                        (output / log_file.name).write_text(
                            json.dumps(types, indent=2), encoding="utf-8"
                        )
                    raise
                context.close()
                print(
                    f"{provider}: attachment, Usage, download, encoded file, read failure, first send, queue cancellation and restart passed",
                    flush=True,
                )
            check_guest_workspace(browser, base_url, guest_token, sessions)


if __name__ == "__main__":
    main()
