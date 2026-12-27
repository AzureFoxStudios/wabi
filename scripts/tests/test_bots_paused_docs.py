"""The docs promise about pausing all bots only what the server does.

This checks that the words are there and that certain claims are not. The Rust
contract tests, the helper's tests and the worker's tests check that the words
are true.
"""
import pathlib
import re
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
FALSE = re.compile(
    r"every door is (shut|closed)|bots are off everywhere|permanent(ly)? (stop|block)|cannot be undone"
    r"|(hides?|hidden) from the server|own AI account",
    re.IGNORECASE,
)


def section(path, heading):
    """The text from a heading or bold lead-in to the next one."""
    text = (ROOT / path).read_text(encoding="utf-8")
    start = text.index(heading)
    rest = text[start + len(heading):]
    end = re.search(r"\n(#{1,3} |\*\*[A-Z][^*\n]+\*\*)", rest)
    return " ".join((heading + (rest[: end.start()] if end else rest)).split())


class BotsPausedDocs(unittest.TestCase):
    def test_security_model(self):
        text = section("docs/SECURITY-MODEL.md", "**Pausing all bots")
        self.assertNotRegex(text, FALSE)

    def test_backup_guide(self):
        text = section("docs/deployment/BACKUP_AND_RECOVERY.md", "## Pause of all bots")
        self.assertNotRegex(text, FALSE)

    def test_project_assistant(self):
        text = section("docs/features/PROJECT_ASSISTANT.md", "## While all bots are paused")
        for words in ("not marked failed", "cancel", "one at a time", "started again", "provider key",
                      "nothing else in that Project starts", "do not expire"):
            self.assertIn(words, text)
        self.assertNotRegex(text, r"requests? (is|are) refused|the same worker takes it back")
        self.assertNotRegex(text, FALSE)

    def test_status_says_where_it_runs_and_what_was_not_tried(self):
        """It went live before it was in main, so the page has to name both, and the missing trial."""
        text = section("docs/PROJECT_STATUS.md", "## Pause all bots")
        self.assertRegex(text, r"live since \d+ \w+ \d{4}|not live")
        self.assertRegex(text, r"in `main`")
        self.assertIn("not tried with a real AI app", text)
        self.assertNotRegex(text, FALSE)


if __name__ == "__main__":
    unittest.main()
