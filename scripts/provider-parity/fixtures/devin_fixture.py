#!/usr/bin/env python3
import sys, json, sqlite3, os, time, uuid
from pathlib import Path
from urllib.parse import quote

root = Path(os.environ["CLOUDUI_PARITY_FIXTURE_ROOT"])
rel = "docs/Встреча с командой/transcript.md"
encoded = quote(str(root / "project" / rel))
plain = str(root / "project" / "docs" / "notes.md")
answer = f"Готов результат.\n\n[Кириллический источник]({encoded}:3)\n\n[Локальный текст]({plain})\n\n[Ссылка на строку]({plain}:3)\n\n[Относительный путь](docs/notes.md)\n\n[Раздел Markdown](docs/notes.md#section)\n\n[Скачать отчёт](docs/report.pdf)\n\n[Отсутствующий файл](docs/missing.md)"
if "--version" in sys.argv:
    print("devin 3000.16.16 (fixture)")
    sys.exit()
if "models" in sys.argv:
    print(
        json.dumps(
            {
                "models": [
                    {"id": "swe-2-high", "uid": "swe-2-high", "name": "SWE-2 High"}
                ]
            }
        )
    )
    sys.exit()
if "auth" in sys.argv:
    print("Logged in")
    sys.exit()


def send(**d):
    print(json.dumps({"jsonrpc": "2.0", **d}, ensure_ascii=False), flush=True)


def history(sid, text):
    d = root / "devin-account/devin/cli/sessions.db"
    with sqlite3.connect(d) as c:
        c.execute(
            "create table if not exists sessions(id text primary key,working_directory text,title text,created_at integer,last_activity_at integer,main_chain_id integer,model text,hidden integer default 0)"
        )
        c.execute(
            "create table if not exists message_nodes(row_id integer primary key autoincrement,session_id text,node_id integer,parent_node_id integer,chat_message text,created_at integer)"
        )
        n = c.execute(
            "select coalesce(max(node_id),0) from message_nodes where session_id=?",
            (sid,),
        ).fetchone()[0]
        now = time.time()
        for i, (role, value) in enumerate((("user", text), ("assistant", answer)), 1):
            body = {
                "role": role,
                "content": value,
                "metadata": {
                    "created_at": int(now) + i,
                    "is_user_input": role == "user",
                },
            }
            c.execute(
                "insert into message_nodes(session_id,node_id,parent_node_id,chat_message,created_at) values(?,?,?,?,?)",
                (sid, n + i, n + i - 1 or None, json.dumps(body), int(now) + i),
            )
        c.execute(
            "insert into sessions(id,working_directory,title,created_at,last_activity_at,main_chain_id) values(?,?,?,?,?,?) on conflict(id) do update set last_activity_at=excluded.last_activity_at,main_chain_id=excluded.main_chain_id",
            (sid, str(root / "project"), "Диалог Devin QA", int(now), int(now), n + 2),
        )


for l in sys.stdin:
    try:
        m = json.loads(l)
    except ValueError:
        continue
    q = m.get("method")
    i = m.get("id")
    a = m.get("params") or {}
    if i is None:
        continue
    if q == "initialize":
        send(
            id=i,
            result={"protocolVersion": 1, "agentCapabilities": {"loadSession": True}},
        )
    elif q == "session/new":
        send(id=i, result={"sessionId": "qa-" + str(uuid.uuid4())})
    elif q == "session/load":
        send(id=i, result={"sessionId": a["sessionId"]})
    elif q == "session/prompt":
        sid = a["sessionId"]
        text = "\n".join(y.get("text", "") for y in a.get("prompt", []))
        with (root / "fixtures/devin-requests.jsonl").open("a") as f:
            f.write(
                json.dumps(
                    {
                        "content_types": [x.get("type") for x in a.get("prompt", [])],
                        "received_image_tag": "<images_input>" in text,
                        "received_file_tag": "<files_input>" in text,
                    }
                )
                + "\n"
            )
        if "[ERROR]" in text:
            send(id=i, error={"code": -32002, "message": "Fixture unavailable"})
            continue

        def update(**x):
            send(method="session/update", params={"sessionId": sid, "update": x})

        update(
            sessionUpdate="agent_thought_chunk",
            content={"type": "text", "text": "Проверяю источники."},
        )
        update(
            sessionUpdate="tool_call",
            toolCallId="qa-fixture",
            title="Чтение тестового документа",
            kind="read",
            status="in_progress",
        )
        time.sleep(0.45)
        update(
            sessionUpdate="tool_call_update",
            toolCallId="qa-fixture",
            status="completed",
        )
        if "[HOLD]" in text:
            deadline = time.monotonic() + 45
            while not (root / "fixtures/release-hold").exists() and time.monotonic() < deadline:
                time.sleep(0.05)
        update(
            sessionUpdate="agent_message_chunk",
            content={"type": "text", "text": answer},
        )
        history(sid, text)
        send(id=i, result={"stopReason": "end_turn"})
    else:
        send(id=i, result={})
