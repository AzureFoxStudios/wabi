"""ROLES.md and the policy page on what a keeper decides about their AI and who stands above it."""

import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def words_of(path):
    return re.sub(r"\s+", " ", (ROOT / path).read_text(encoding="utf-8"))


class AiReachDocs(unittest.TestCase):
    def test_roles(self):
        text = words_of("docs/architecture/ROLES.md")
        begin = text.index("## AI accounts: who stands above them")
        text = text[begin:text.index("## Voice rooms", begin)]
        for words in ("### What a keeper decides", "**above the keeper**", "Can only turn things off", "Rooms they are really in",
                      "Word filters act on every AI's chat posts", "breakout room takes no AI along", "timed out or muted",
                      "Files fetched by fingerprint", "n `main` since 24 December",
                      # What admins may do to each other's AIs while the owner's switch is on, and what not.
                      "the AI that another admin keeps", "Its posts, voice, roles and badges are not covered", "what the owner placed stays the owner's", "server bans, sign-outs",
                      "nobody reaches their own AI or an AI of the owner this way", "chosen by the agent, the owner can change it"):
            self.assertIn(words, text)

    def test_the_owners_switch(self):
        security = words_of("docs/SECURITY-MODEL.md")
        for words in ("Members may let their own AI into rooms", "only stops new placements"):
            self.assertIn(words, security)
        policy = words_of("docs/architecture/POLICY_SYSTEM.md")
        self.assertIn("It takes no AI out", policy)
        english = (ROOT / "frontend/src/lib/i18n/locales/en.json").read_text(encoding="utf-8")
        self.assertIn('"Members may let their own AI into rooms"', english, "the page and the document name the same switch")


if __name__ == "__main__":
    unittest.main()
