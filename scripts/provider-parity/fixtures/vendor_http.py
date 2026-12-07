from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from datetime import datetime, timezone
import json, threading, time, os
from urllib.parse import quote
from pathlib import Path

root = Path(os.environ["CLOUDUI_PARITY_FIXTURE_ROOT"])
rel = "docs/Встреча с командой/transcript.md"
encoded = quote(str(root / "project" / rel))
plain = str(root / "project" / "docs" / "notes.md")
answer = f"Готов результат.\n\n[Кириллический источник]({encoded}:3)\n\n[Локальный текст]({plain})\n\n[Ссылка на строку]({plain}:3)\n\n[Относительный путь](docs/notes.md)\n\n[Раздел Markdown](docs/notes.md#section)\n\n[Скачать отчёт](docs/report.pdf)\n\n[Отсутствующий файл](docs/missing.md)"


class Server(BaseHTTPRequestHandler):
    def sendj(self, v, code=200):
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps(v).encode())

    def do_GET(self):
        if self.path.endswith("accounts/check"):
            return self.sendj(
                {
                    "accounts": [
                        {
                            "id": "acceptance-account",
                            "workspace_backend_origin": "https://chatgpt.com",
                            "account_routing_override": "NO_CONSTRAINT",
                            "plan_type": "self_serve_business_prolite",
                        }
                    ]
                }
            )
        if self.path.endswith("/wham/usage"):
            return self.sendj(
                {
                    "account_id": "acceptance-account",
                    "user_id": "isolated-user",
                    "ordinary_usage_allowed": True,
                    "plan_type": "self_serve_business_prolite",
                    "rate_limit": {
                        "allowed": True,
                        "limit_reached": False,
                        "primary_window": {
                            "used_percent": 34,
                            "limit_window_seconds": 604800,
                            "reset_at": int(time.time()) + 259260,
                            "reset_after_seconds": 259260,
                        },
                    },
                    "credits": {"has_credits": False, "unlimited": False},
                    "rate_limit_reset_credits": {"available_count": 0},
                }
            )
        if self.path.endswith("rate-limit-reset-credits"):
            return self.sendj({"available_count": 0, "credits": []})
        self.sendj({"data": [], "plugins": []})

    def do_POST(self):
        d = json.loads(
            self.rfile.read(int(self.headers.get("Content-Length", "0"))) or "{}"
        )
        if self.path.endswith("SeatManagementService/GetUserStatus"):
            return self.sendj(
                {
                    "userStatus": {
                        "email": "devin@qa.example",
                        "planStatus": {
                            "planInfo": {"planName": "Pro"},
                            "dailyQuotaRemainingPercent": 86,
                            "weeklyQuotaRemainingPercent": 65,
                            "dailyQuotaResetAtUnix": str(int(time.time()) + 4000),
                            "weeklyQuotaResetAtUnix": str(int(time.time()) + 36000),
                            "overageBalanceMicros": "120000",
                        },
                    }
                }
            )
        if not self.path.endswith("/responses"):
            return self.sendj({"error": "fixture route"}, 404)
        try:
            summary = {
                "model": d.get("model"),
                "effort": (d.get("reasoning") or {}).get("effort"),
                "input_content_types": [
                    x.get("type")
                    for y in d.get("input", [])
                    if y.get("role") == "user"
                    for x in y.get("content", [])
                ],
                "user_messages": sum(
                    y.get("role") == "user" for y in d.get("input", [])
                ),
            }
            with (root / "fixtures/codex-requests.jsonl").open("a") as f:
                f.write(json.dumps(summary) + "\n")
            rid = "resp_" + str(time.time_ns())
            iid = "msg_" + str(time.time_ns())
            usage = {
                "input_tokens": 30,
                "output_tokens": 80,
                "total_tokens": 110,
                "input_tokens_details": {"cached_tokens": 0},
                "output_tokens_details": {"reasoning_tokens": 0},
            }
            event = lambda t, **v: {"type": t, **v}
            item = {
                "type": "message",
                "id": iid,
                "role": "assistant",
                "status": "completed",
                "content": [{"type": "output_text", "text": answer, "annotations": []}],
            }
            streaming = [
                event("response.created", response={"id": rid}),
                event(
                    "response.output_item.added",
                    output_index=0,
                    item={**item, "status": "in_progress", "content": []},
                ),
                event(
                    "response.output_text.delta",
                    item_id=iid,
                    output_index=0,
                    content_index=0,
                    delta="Готов результат.",
                ),
                event(
                    "response.output_text.delta",
                    item_id=iid,
                    output_index=0,
                    content_index=0,
                    delta=answer[len("Готов результат.") :],
                ),
                event("response.output_item.done", output_index=0, item=item),
                event(
                    "response.completed",
                    response={"id": rid, "status": "completed", "usage": usage},
                ),
            ]
            hold = any(
                "[HOLD]" in z.get("text", "")
                for m in d.get("input", [])
                if m.get("role") == "user"
                for z in m.get("content", [])
            )
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("x-request-id", rid)
            self.end_headers()
            for i, e in enumerate(streaming):
                self.wfile.write(
                    (
                        "event: "
                        + e["type"]
                        + "\ndata: "
                        + json.dumps({**e, "sequence_number": i}, ensure_ascii=False)
                        + "\n\n"
                    ).encode()
                )
                self.wfile.flush()
                if hold and i == 2:
                    deadline = time.monotonic() + 45
                    while not (root / "fixtures/release-hold").exists() and time.monotonic() < deadline:
                        time.sleep(0.05)
                else:
                    time.sleep(0.18)
        except (BrokenPipeError, ConnectionResetError):
            pass


ThreadingHTTPServer(
    ("127.0.0.1", int(os.environ["CLOUDUI_PARITY_VENDOR_PORT"])), Server
).serve_forever()
