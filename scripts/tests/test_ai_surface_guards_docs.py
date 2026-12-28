"""The docs say what the AI guardrails do and what they do not stop.

This checks that the words are there. The Rust contract tests check that the
words are true.
"""
import pathlib
import re
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
SECURITY = "docs/SECURITY-MODEL.md"
OVERCLAIM = re.compile(r"\b(is|are)\s+(tamper-proof|operator-blind)\b", re.IGNORECASE)


def words_of(path):
    return " ".join((ROOT / path).read_text(encoding="utf-8").split())


def between(path, start, end):
    text = words_of(path)
    begin = text.index(start)
    return text[begin:text.index(end, begin)]


class AiSurfaceGuardsDocs(unittest.TestCase):
    def test_bot_log(self):
        text = between(SECURITY, "**Bot audit log.**", "The log and private chats")
        for words in ("wiki_page_created", "card_claimed", "forum_post_created", "targetKind", "targetId", "`via`",
                      "room_write_limit", "waiting_for_a_person", "`created`", "No text is stored",
                      "Refused votes", "not tamper evidence", "n `main` since 24 December"):
            self.assertIn(words, text)

    def test_no_overclaim(self):
        for path in (SECURITY, "docs/architecture/POLICY_SYSTEM.md", "docs/features/PROJECT_ASSISTANT.md",
                     "docs/architecture/ROLES.md", "docs/PROJECT_STATUS.md"):
            self.assertNotRegex(words_of(path), OVERCLAIM)


if __name__ == "__main__":
    unittest.main()
