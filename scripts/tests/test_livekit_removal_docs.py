"""The documents say what the LiveKit removal does, and claim no more than that.

These tests read text. They cannot show that the documents match the code beyond
the phrases below.
"""

from pathlib import Path
import re
import unittest

ROOT = Path(__file__).resolve().parents[2]
GUIDE = (ROOT / "docs/deployment/SHARED_MEDIA_NODE_SETUP.md").read_text(encoding="utf-8")
STATUS = (ROOT / "docs/PROJECT_STATUS.md").read_text(encoding="utf-8")
SECTION = GUIDE.split("## 4c. Who has to leave a LiveKit call\n", 1)[-1].split("\n## ", 1)[0]


def flat(text: str) -> str:
    return " ".join(text.split())


def part(heading: str) -> str:
    """The text under one heading of section 4c that starts with these words."""
    return flat(SECTION.split(f"\n### {heading}", 1)[1].split("\n### ", 1)[0])


class LivekitRemovalDocsTest(unittest.TestCase):
    def test_the_guide_says_what_an_operator_has_to_know(self):
        section = flat(SECTION)
        for text in ("`remove_participants`", "`remove_room_participants`", "60 seconds", "one hour",
                     "Update both programs", "not tried against a real LiveKit server",
                     "the person may still be in a LiveKit call", "unsupported media operation",
                     "does not tell the Wabi server yet"):
            with self.subTest(text=text):
                self.assertIn(text, section)

    def test_every_removal_is_called_experimental(self):
        for heading in ("After a sign-out or a server ban", "After a voice kick", "After a channel ban"):
            with self.subTest(heading=heading):
                self.assertIn("experimental", part(heading))

    def test_a_kick_is_not_described_as_a_ban(self):
        kick = part("After a voice kick")
        self.assertIn("A kick is not a ban", kick)
        self.assertIn("join again", kick)
        ban = part("After a channel ban")
        for text in ("breakout", "one hour", "lift"):
            self.assertIn(text, ban)

    def test_a_restart_is_not_hidden(self):
        self.assertRegex(part("How long it holds"), r"restart of the Media Node [^.]*reconnect")

    def test_nothing_promises_more_than_a_request(self):
        for name, text in (("guide", GUIDE), ("status", STATUS)):
            for claim in ("removed instantly", "cannot rejoin", "kicked for good"):
                with self.subTest(document=name, claim=claim):
                    self.assertNotIn(claim, flat(text).lower())

    def test_the_status_page_is_current_and_keeps_its_history(self):
        self.assertNotIn("a media connection on the experimental LiveKit relay is not ended", STATUS)
        self.assertIn("**Build round 8c2 (11 December, `eafd701` to `dd7342c`):**", STATUS)
        sentences = re.split(r"(?<=[.;]) ", flat(STATUS))
        self.assertTrue(any("kick" in one and "experimental LiveKit" in one for one in sentences))


if __name__ == "__main__":
    unittest.main()
