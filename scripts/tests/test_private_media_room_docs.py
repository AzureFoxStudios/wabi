"""The documents say what the automatic close of a private media room does."""
from __future__ import annotations

import pathlib
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
PLAN = "docs/plans/2026-12-08-authorization-adjudication.md"
REPORT = "docs/audits/2026-12-authorization-adjudication.md"
SETUP = "docs/deployment/SHARED_MEDIA_NODE_SETUP.md"
NODES = "docs/architecture/SHARED_MEDIA_NODES.md"
STATUS = "docs/PROJECT_STATUS.md"
SAYS = "closes by itself"


def _read(path: str) -> str:
    return (ROOT / path).read_text(encoding="utf-8")


def _told(path: str) -> list[str]:
    """The paragraphs, or the lines of a list or table, that speak of the close."""
    parts = [line for part in _read(path).split("\n\n") for line in part.replace("\n|", "\n- ").split("\n- ")]
    return [text for text in (" ".join(part.split()) for part in parts) if SAYS in text]


class PrivateMediaRoomDocsTest(unittest.TestCase):
    def test_the_report_no_longer_lists_it_as_not_built(self) -> None:
        for line in _read(REPORT).splitlines():
            if line.startswith("Not built:"):
                self.assertNotIn("closing a private media room automatically", line)

    def test_every_document_says_so_and_promises_no_erasing(self) -> None:
        for path in (PLAN, REPORT, SETUP, NODES, STATUS):
            told = _told(path)
            self.assertTrue(told, f"{path} does not say that the room {SAYS}")
            for part in told:
                self.assertNotIn("deleted", part, path)
                self.assertNotIn("is erased", part, path)

    def test_the_period_in_the_plan_is_the_one_in_the_code(self) -> None:
        plan = _read(PLAN)
        self.assertTrue("PRIVATE_ROOM_EMPTY_PERIOD" in plan and "5 minutes" in plan)
        code = _read("core/crates/wabi-server/src/media/mod.rs")
        self.assertTrue("PRIVATE_ROOM_EMPTY_PERIOD: Duration = Duration::from_secs(300);" in code)


if __name__ == "__main__":
    unittest.main()
