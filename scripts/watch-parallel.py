"""Read-only monitor of selected VD chats. Private config and reports live outside Git."""

import argparse
import collections
import hashlib
import itertools
import json
import os
import re
import time
import urllib.request
from pathlib import Path


def now():
    return int(time.time() * 1000)


def key(value):
    return hashlib.sha256(str(value).encode()).hexdigest()[:12]


def save(path, data):
    tmp = path.with_suffix(path.suffix + ".new")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=1) + "\n")
    tmp.replace(path)


def append(path, data):
    with path.open("a") as stream:
        stream.write(json.dumps(data, ensure_ascii=False) + "\n")


def read_lines(path):
    if path.exists():
        with path.open() as lines:
            for line in lines:
                try:
                    yield json.loads(line)
                except ValueError:
                    continue


def signal(title):
    for label, pattern in [
        ("device", "切换设备|switch.device"),
        ("desktop", "computer.use|桌面操作|操作电脑|操控电脑|使用电脑"),
        ("mcp", "figma_(context|operations|delivery)|vizzie-figma"),
        ("local", "本机入口|本地入口"),
    ]:
        if re.search(pattern, title or "", re.IGNORECASE):
            return label
    return "other"


def summarize(chat, spec, stamp, ack):
    events = chat["events"]
    facts, pending, flags, tools = [], {}, set(), {}
    totals = collections.Counter()
    last = events[0]["at"]
    waiting = {}
    canvas_starts = {}
    delivered = 0
    current = None
    for e in events:
        d, kind, at = e["data"], e["kind"], e["at"]
        row = {"seq": e["seq"], "at": at, "kind": kind, "request": key(e.get("requestId"))}
        last = at
        if e["seq"] != len(facts) + 1:
            flags.add("sequence_gap")
        if e["seq"] in ack:
            row["panel_ms"] = ack[e["seq"]] - at
        target = None
        if kind == "user":
            target = d["selection"]
            current = {"start": at, "end": None, "reply_chars": 0, "max_gap_ms": 0}
            delivered = 0
            if not totals["turns"] and [n.get("id") for n in target.get("nodes", [])] != [
                spec["master"]
            ]:
                flags.add("selection_changed")
            totals["turns"] += 1
            row["skill"] = bool(d.get("skill"))
        elif kind in ("question", "permission"):
            waiting[d["id"]] = at
            totals[kind] += 1
        elif kind in ("question_resolved", "permission_resolved"):
            row["wait_ms"] = at - waiting.pop(d["id"], at)
            totals["input_wait_ms"] += row["wait_ms"]
            row["action"] = d.get("action", d.get("outcome"))
        elif kind == "started":
            target = d["binding"]
            row.update(
                model=d.get("model"),
                effort=d.get("effort"),
                transport=d.get("mcpRegistration", {}).get("transport"),
            )
            if (row["model"], row["effort"]) != (spec["model"], spec["effort"]):
                flags.add("model_changed")
        elif kind == "native":
            update = d.get("sessionUpdate")
            row.update(update=update)
            if update == "agent_message_chunk":
                size = len((d.get("content") or {}).get("text", ""))
                row["chars"] = size
                current["reply_chars"] += size
            if d.get("toolCallId"):
                tid = key(d["toolCallId"])
                row.update(tool=tid, category=signal(d.get("title")), status=d.get("status"))
                if row["category"] in ("desktop", "device"):
                    flags.add(row["category"] + "_candidate")
                if row["status"] in ("pending", "in_progress"):
                    tools.setdefault(tid, at)
                elif tid in tools:
                    row["elapsed_ms"] = at - tools.pop(tid)
                if row["status"] == "failed":
                    totals["tool_errors"] += 1
                if "连接器暂时不可用" in str(d.get("content", ""))[:1200]:
                    flags.add("native_unavailable")
        elif kind == "canvas_started":
            target = d["binding"]
            call = (e.get("requestId"), d["callId"])
            canvas_starts[call] = (at, d.get("writes"))
            pending[call] = canvas_starts[call]
            row.update(batch=key(d["callId"]), writes=d.get("writes"))
        elif kind == "canvas_finished":
            # A late receipt can follow an unknown outcome, even in a later turn.
            call = (e.get("requestId"), d["callId"])
            pending.pop(call, None)
            start, writes = canvas_starts.get(call, (at, None))
            if d.get("reconciled"):
                row["reconciled"] = True
                totals["reconciled"] += 1
            result = d.get("result") or {}
            row.update(
                batch=key(d["callId"]), writes=writes, status=d["state"], elapsed_ms=at - start
            )
            if d["state"] == "done":
                target = result
                if writes is None:
                    flags.add("missing_canvas_start")
                else:
                    totals["write_batches" if writes else "read_batches"] += 1
                row["nodes"] = [
                    n["id"]
                    for n in result.get("results", [])
                    if isinstance(n, dict) and re.fullmatch("[0-9]+:[0-9]+", str(n.get("id")))
                ]
            else:
                totals["canvas_errors"] += 1
                if writes:
                    flags.add("check_before_replay")
        elif kind == "delivery":
            row["delivery"] = {k: d.get(k) for k in ("total", "verified", "remaining", "review")}
        elif kind == "finished":
            current["end"] = at
            row["status"] = d.get("state")
            if d.get("canvasOutcome") == "unknown":
                flags.add("check_before_replay")
            if row["status"] == "done" and not current["reply_chars"]:
                flags.add("check_missing_reply")
        if target is not None:
            row["page"] = target.get("pageId")
            if row["page"] != spec["page"] or key(target.get("fileKey")) != spec["file"]:
                flags.add("binding_mismatch")
            if target.get("chatId", chat["id"]) != chat["id"] or target.get(
                "requestId", e.get("requestId")
            ) != e.get("requestId"):
                flags.add("request_mismatch")
        if row.get("chars"):
            delivered = max(delivered, e["seq"])
        if (
            current
            and facts
            and kind != "user"
            and not waiting
            and not kind.endswith("_resolved")
            and (not current["end"] or kind == "finished")
        ):
            current["max_gap_ms"] = max(current["max_gap_ms"], at - facts[-1]["at"])
        facts.append(row)
    if any(stamp - t > 45000 and w for t, w in pending.values()):
        flags.add("check_before_replay")
    latest_ack = max(ack, default=0)
    if any(e["seq"] not in ack and stamp - e["at"] > 30000 for e in events):
        flags.add("panel_ack_behind")
    if chat["state"] in ("connecting", "running") and stamp - last > 180000:
        flags.add("inspect_silence")
    report = {
        "chat": chat["id"][:8],
        "state": chat["state"],
        "start": events[0]["at"],
        "last": last,
        "seq": events[-1]["seq"],
        "ack": latest_ack,
        "flags": sorted(flags),
        "counts": dict(totals),
        "pending": len(pending),
        "latest_turn": current,
        "wait_seconds": (stamp - min(waiting.values())) // 1000 if waiting else 0,
        "last_reply_event": delivered,
        "last_reply_ack": bool(delivered and delivered in ack),
        "delivery": next((f["delivery"] for f in reversed(facts) if "delivery" in f), None),
    }
    return report, facts


def capture(folder):
    cfg = json.loads((folder / "config.json").read_text())
    src = Path(cfg["source"])
    stamp = now()
    if not src.is_dir():
        raise FileNotFoundError()
    chats = {}
    for path in src.glob("*.json"):
        if (
            not re.fullmatch(r"[0-9a-fA-F-]{36}", path.stem)
            or path.stat().st_mtime * 1000 < cfg["since"]
        ):
            continue
        chat = json.loads(path.read_text())
        events = chat.get("events") or []
        if chat.get("id") != path.stem or not events or events[0]["at"] < cfg["since"]:
            continue
        first = events[0]["data"]
        for name, spec in cfg["tasks"].items():
            if key(first.get("text", "").strip()) in spec.get("prompts", []) or chat.get(
                "id"
            ) in spec.get("chats", []):
                chats[chat["id"]] = (name, spec, chat)
    acks = collections.defaultdict(dict)
    for d in read_lines(src / "delivery.ndjson"):
        if d["chatId"] in chats:
            acks[d["chatId"]].setdefault(d["seq"], d["at"])
    runs = collections.defaultdict(list)
    for cid, (name, spec, chat) in chats.items():
        report, facts = summarize(chat, spec, stamp, acks[cid])
        runs[name].append(report)
        save(folder / (report["chat"] + ".events.json"), facts)
    for attempts in runs.values():
        attempts.sort(key=lambda r: r["start"])
    trace = folder / "timing.ndjson"
    seen = collections.Counter(json.dumps(item, sort_keys=True) for item in read_lines(trace))
    for suffix in (".1", ""):
        for item in read_lines(src / ("canvas-timing.ndjson" + suffix)):
            if item["at"] < cfg["since"]:
                continue
            # Keep the diagnostic fields only, even if the connector adds more.
            item = {
                k: item[k]
                for k in (
                    "at",
                    "stage",
                    "turn",
                    "page",
                    "connection",
                    "batch",
                    "tool",
                    "attempt",
                    "ms",
                    "status",
                    "writes",
                    "transport",
                )
                if k in item
            }
            token = json.dumps(item, sort_keys=True)
            if seen[token]:
                seen[token] -= 1
            else:
                append(trace, item)
    try:
        with urllib.request.urlopen(
            f"http://127.0.0.1:{int(cfg['port'])}/health", timeout=3
        ) as res:
            health = json.load(res)
        connected = health["connected"] and health["product"] == "vizzie-deskmate"
    except (OSError, ValueError, KeyError):
        connected = False
    status = {"at": stamp, "connected": connected, "runs": runs}
    save(folder / "latest.json", status)
    append(
        folder / "samples.ndjson",
        {
            "at": stamp,
            "connected": connected,
            "chats": {
                a["chat"]: [a["state"], a["seq"], a["ack"], a["flags"]]
                for v in runs.values()
                for a in v
            },
        },
    )
    return status


def main(folder, mode):
    os.umask(0o077)
    if mode == "watch":
        while not (folder / "STOP").exists():
            try:
                capture(folder)
            except (OSError, ValueError, KeyError, TypeError) as exc:
                append(folder / "errors.ndjson", {"at": now(), "error": type(exc).__name__})
            time.sleep(10)
        return
    if mode == "once":
        capture(folder)
        return
    if mode not in ("status", "check"):
        raise ValueError("use watch, once, status or check")
    info = json.loads((folder / "latest.json").read_text())
    info["age_seconds"] = (now() - info["at"]) // 1000
    samples = list(read_lines(folder / "samples.ndjson"))
    roles = {a["chat"]: role for role, runs in info["runs"].items() for a in runs}
    active = [
        s
        for s in samples
        if len({roles[k] for k, v in s["chats"].items() if v[0] == "running" and k in roles}) >= 2
    ]
    info["parallel_samples"] = len(active)
    info["captures_over_60s_apart"] = sum(
        b["at"] - a["at"] > 60000 for a, b in itertools.pairwise(samples)
    )
    stats = collections.defaultdict(collections.Counter)
    for row in read_lines(folder / "timing.ndjson"):
        if "turn" not in row:
            continue
        count = stats[row["turn"]]
        if row["stage"] == "mcp":
            count[row["transport"]] += 1
        if row["stage"] in ("receipt_unknown", "reconnect", "agent_idle", "tool_idle"):
            count[row["stage"]] += 1
        if row["stage"] == "receipt":
            count["max_receipt_ms"] = max(count["max_receipt_ms"], row["ms"])
        if row["stage"] == "agent_return":
            count["max_tool_ms"] = max(count["max_tool_ms"], row["ms"])
    info["timing"] = stats
    if mode == "check":
        append(folder / "checks.ndjson", info)
    print(json.dumps(info, ensure_ascii=False, indent=1))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("folder", type=Path, help="private run directory containing config.json")
    parser.add_argument("mode", choices=["watch", "once", "status", "check"])
    args = parser.parse_args()
    main(args.folder, args.mode)
