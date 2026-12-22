"""An account that cannot be read gets a server error from private access, not "members only"."""

import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def read(path):
    return (ROOT / path).read_text(encoding="utf-8")


def line(path, start):
    return next(row for row in read(path).splitlines() if row.startswith(start))


class TailcatUnreadableAccountDocs(unittest.TestCase):
    def test_skill_rule(self):
        text = " ".join(read(".agents/skills/wabi-tailcat-access/SKILL.md").split())
        rule = text[text.index("8. **Private access is for registered"):text.index("9. **A server ban")]
        self.assertNotIn("missing or unreadable account)", rule)
        self.assertIn("500", rule)

    def test_records(self):
        self.assertIn("500", line("docs/plans/2026-12-08-authorization-adjudication.md", "| 13 | May a guest"))
        self.assertIn("500", line("docs/audits/2026-12-authorization-adjudication.md", "| **13, the two routes.**"))

    def test_code_comment(self):
        self.assertNotIn("refused like every standing other than",
                         read("core/crates/wabi-server/src/api/tailcat.rs").replace("\n/// ", " "))


if __name__ == "__main__":
    unittest.main()
