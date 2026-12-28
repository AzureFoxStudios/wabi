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


if __name__ == "__main__":
    unittest.main()
