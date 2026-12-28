"""ROLES.md and the policy page on what a keeper decides about their AI and who stands above it."""

import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def words_of(path):
    return re.sub(r"\s+", " ", (ROOT / path).read_text(encoding="utf-8"))


class AiReachDocs(unittest.TestCase):

    def test_the_owners_switch(self):
        security = words_of("docs/SECURITY-MODEL.md")
        for words in ("Members may let their own AI into rooms", "only stops new placements"):
            self.assertIn(words, security)
        english = (ROOT / "frontend/src/lib/i18n/locales/en.json").read_text(encoding="utf-8")
        self.assertIn('"Members may let their own AI into rooms"', english, "the page and the document name the same switch")


if __name__ == "__main__":
    unittest.main()
