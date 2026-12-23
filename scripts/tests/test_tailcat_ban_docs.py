"""The guides say what a server ban does to private access. Words only, not behaviour."""

import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def read(path):
    return " ".join((ROOT / path).read_text(encoding="utf-8").split())


class TailcatBanDocs(unittest.TestCase):
    def test_operator_guide(self):
        text = read("docs/features/PRIVATE_ACCESS_GUIDE.md")
        self.assertNotIn("only that device loses access", text)
        for words in ("banned", "ban is lifted", "A channel ban or a timeout does not affect private access",
                      "forget the old key", "The owner's devices are never cut off"):
            self.assertIn(words, text)

    def test_skill_rules(self):
        text = read(".agents/skills/wabi-tailcat-access/SKILL.md")
        ban_rule = text[text.index("9. **A server ban"):text.index("## Where things are")]
        for words in ("banned", "lifted", "A channel ban, a timeout or an IP ban does not count",
                      "keys.json and the ban list are never rewritten", "deletes a registered account",
                      "refresh_private_access", "once more"):
            self.assertIn(words, ban_rule)

    def test_older_documents_point_to_the_rule(self):
        note = read("docs/testing/TAILCAT_HARDENING_2026-09-21.md")
        self.assertIn("PRIVATE_ACCESS_GUIDE.md", note)
        self.assertIn("2026-12-11", note)
        self.assertNotIn("Revocation drops only that member, live",
                         read("docs/plans/2026-09-01-tailcat-private-access.md"))


if __name__ == "__main__":
    unittest.main()
