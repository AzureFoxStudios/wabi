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

    def test_limits_outside_chat(self):
        whole = words_of(SECURITY)
        self.assertNotIn("bounded by channel grants only", whole)
        self.assertNotIn("have no such limit. ", between(SECURITY, "- Forum threads, wiki pages and cards have", "above."))
        text = between(SECURITY, "**How much an AI writes outside chat**", "**Whose paid AI a bot is**")
        for words in ("n `main` since 24 December", "never for a person", "a restart begins the minute again", "guest's post",
                      "429", "403", "1 and 1", "one vote on a forum post", "together count as one vote", "in a human space they are left out", "uses up its own account"):
            self.assertIn(words, text)

    def test_who_pays(self):
        text = between(SECURITY, "**Whose paid AI a bot is**", "Moving a request to another bot")
        for words in ("n `main` since 24 December", "Only the marked member shares it", "answers only that member, the AIs they keep",
                      "answer nobody in chat", "Wabi sees no key and no bill", "cannot be called back", "503"):
            self.assertIn(words, text)

    def test_settings_table(self):
        row = [line for line in (ROOT / "docs/architecture/POLICY_SYSTEM.md").read_text(encoding="utf-8").splitlines()
               if line.startswith("| `bot_surface_limits`")]
        self.assertEqual(len(row), 1)
        for words in ("forumWaitAfter", "writesPerMinutePerRoom", "10, 20", "unreadable"):
            self.assertIn(words, row[0])

    def test_older_version(self):
        text = between("docs/deployment/BACKUP_AND_RECOVERY.md", "## How much AIs write", "## Deleting channels")
        for words in ("bot_surface_limits", "bot_ai_sponsors.json", "older version", "every member of a Project can then use",
                      "never writes over the file", "Not rehearsed"):
            self.assertIn(words, text)

    def test_votes_assistant_and_status(self):
        self.assertIn("An account has one vote on a forum post", words_of("docs/architecture/ROLES.md"))
        text = between("docs/features/PROJECT_ASSISTANT.md", "## Whose AI pays", "## Human spaces")
        for words in ("write limit", "429", "stays exactly as it was", "In chat rooms a marked bot answers only that member and their own AIs", "**paused**"):
            self.assertIn(words, text)
        self.assertIn("**Guardrails for AI use", words_of("docs/PROJECT_STATUS.md"))

    def test_no_overclaim(self):
        for path in (SECURITY, "docs/architecture/POLICY_SYSTEM.md", "docs/features/PROJECT_ASSISTANT.md",
                     "docs/architecture/ROLES.md", "docs/PROJECT_STATUS.md"):
            self.assertNotRegex(words_of(path), OVERCLAIM)


if __name__ == "__main__":
    unittest.main()
