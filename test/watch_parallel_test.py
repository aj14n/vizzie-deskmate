import contextlib
import io
import json
import runpy
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

watch = runpy.run_path(str(Path(__file__).resolve().parents[1] / "scripts/watch-parallel.py"))


class Replay(unittest.TestCase):
    def setUp(self):
        self.target = {"fileKey": "private", "pageId": "p", "nodes": [{"id": "m"}]}
        self.spec = {"master": "m", "page": "p", "file": watch["key"]("private")}
        self.chat = {"id": "test", "state": "running", "events": []}
        self.event("user", selection=self.target, text="secret")

    def event(self, kind, **data):
        seq = len(self.chat["events"]) + 1
        self.chat["events"].append({"seq": seq, "kind": kind, "data": data, "at": seq * 1000})

    def result(self):
        return watch["summarize"](self.chat, self.spec, 10000, {1: 1010})

    def test_unknown(self):
        self.event("canvas_started", binding=self.target, callId="a", writes=True)
        self.event("canvas_finished", callId="a", state="unknown")
        summary, events = self.result()
        self.assertIn("check_before_replay", summary["flags"])
        self.assertNotIn("write_batches", summary["counts"])
        self.assertNotIn("private", str(events))
        self.assertNotIn("secret", str(events))

    def test_misroute(self):
        self.event("canvas_started", binding=self.target, callId="b", writes=False)
        self.event(
            "canvas_finished", result=dict(self.target, pageId="other"), callId="b", state="done"
        )
        self.assertIn("binding_mismatch", self.result()[0]["flags"])

    def test_input_and_reply(self):
        self.event("question", id="a")
        self.assertEqual(8, self.result()[0]["wait_seconds"])
        self.event("question_resolved", id="a", action="accept")
        self.event("native", sessionUpdate="agent_message_chunk", content={"text": "secret"})
        self.event("finished", state="done")
        s, events = self.result()
        self.assertFalse(s["flags"])
        self.assertEqual(s["counts"]["input_wait_ms"], 1000)
        self.assertFalse(s["last_reply_ack"])
        self.assertNotIn("secret", str(events))

    def test_late_write_receipt(self):
        self.event("canvas_started", binding=self.target, callId="a", writes=True)
        self.event("canvas_finished", callId="a", state="unknown")
        self.event("canvas_finished", callId="a", state="done", reconciled=True, result=self.target)
        s, events = self.result()
        self.assertEqual(1, s["counts"]["write_batches"])
        self.assertEqual(1, s["counts"]["reconciled"])
        self.assertNotIn("read_batches", s["counts"])
        self.assertEqual(0, s["pending"])
        self.assertTrue(events[-1]["reconciled"])

    def test_finish_ack_does_not_confirm_missing_reply_chunk(self):
        self.event("native", sessionUpdate="agent_message_chunk", content={"text": "secret"})
        self.event("finished", state="done")
        self.chat["state"] = "done"
        s, _ = watch["summarize"](self.chat, self.spec, 40000, {1: 1000, 3: 3001})
        self.assertEqual(2, s["last_reply_event"])
        self.assertFalse(s["last_reply_ack"])
        self.assertIn("panel_ack_behind", s["flags"])

    def test_waiting_for_an_answer_is_not_idle(self):
        self.chat["state"] = "waiting_input"
        self.event("question", id="form")
        s, _ = watch["summarize"](self.chat, self.spec, 600000, {1: 1000, 2: 2000})
        self.assertEqual(598, s["wait_seconds"])
        self.assertNotIn("inspect_silence", s["flags"])

    def test_isolated_capture_across_timing_rotation(self):
        with tempfile.TemporaryDirectory() as directory:
            folder = Path(directory)
            src = folder / "source"
            src.mkdir()
            tasks = {}
            for i, title in enumerate(("one", "two", "unrelated")):
                cid = f"{i:08d}-0000-0000-0000-000000000000"
                (src / (cid + ".json")).write_text(json.dumps(dict(self.chat, id=cid)))
                if i < 2:
                    tasks[title] = dict(self.spec, chats=[cid])
            (folder / "config.json").write_text(
                json.dumps({"tasks": tasks, "since": 0, "port": 1234, "source": str(src)})
            )
            timing = src / "canvas-timing.ndjson"
            row = {
                "at": 2000,
                "stage": "mcp",
                "turn": "x",
                "transport": "native",
                "content": "secret",
            }
            timing.write_text(json.dumps(row) + "\n")
            with patch("urllib.request.urlopen", side_effect=OSError):
                watch["capture"](folder)
                # A previous collector may have serialized the same fields in another order.
                trace = folder / "timing.ndjson"
                event = json.loads(trace.read_text())
                trace.write_text(json.dumps(dict(reversed(event.items()))) + "\n")
                timing.rename(src / "canvas-timing.ndjson.1")
                timing.write_text(json.dumps(dict(row, at=3000)) + "\n")
                watch["capture"](folder)
            self.assertEqual(2, len(list(folder.glob("*.events.json"))))
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                watch["main"](folder, "check")
            s = json.loads(out.getvalue())
            self.assertFalse(s["connected"])
            self.assertEqual(2, s["parallel_samples"])
            self.assertEqual(2, s["timing"]["x"]["native"])
            self.assertEqual([s], list(watch["read_lines"](folder / "checks.ndjson")))
            for f in folder.iterdir():
                if f.is_file() and f.name != "config.json":
                    self.assertNotIn("secret", f.read_text())
                    self.assertNotIn("private", f.read_text())


if __name__ == "__main__":
    unittest.main()
