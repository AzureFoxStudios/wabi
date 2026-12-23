"""The guides give the relay password the life the server gives it, and claim no more than was tried."""
import pathlib
import re
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]


class RelayPasswordDocs(unittest.TestCase):
    def setUp(self):
        self.guide = " ".join((ROOT / "docs/deployment/TURN_SETUP.md").read_text(encoding="utf-8").replace("**", "").split())

    def test_two_hours_in_the_code_and_in_the_guides(self):
        code = (ROOT / "core/crates/wabi-server/src/api/auth.rs").read_text(encoding="utf-8")
        self.assertRegex(code, r"TURN_CREDENTIAL_TTL_SECONDS: u64 = 2 \* 60 \* 60;")
        readme = (ROOT / "turn-server/README.md").read_text(encoding="utf-8")
        for text in (self.guide, readme):
            self.assertIn("two hours", text)
            self.assertNotRegex(text, re.compile("24.hour lifetime"))

    def test_clocks_and_limits_are_said(self):
        for words in ("coturn 4.6.1", "It was not tried with the version in the bundled image", "Whose clock counts",
                      "more than two hours ahead refuses every password", "SKIPPED, NOT PASSED",
                      "desktop app from before this change", "stays good until its own 24 hours are over"):
            self.assertIn(words, self.guide)


if __name__ == "__main__":
    unittest.main()
