"""What the documents say about members' own AIs: keys, sign-in, who calls them, the file."""

import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SECURITY = "docs/SECURITY-MODEL.md"
BACKUP = "docs/deployment/BACKUP_AND_RECOVERY.md"


def words_of(path):
    return re.sub(r"\s+", " ", (ROOT / path).read_text(encoding="utf-8"))


def between(path, start, end):
    text = words_of(path)
    begin = text.index(start)
    return text[begin:text.index(end, begin + len(start))]


class MemberAiDocs(unittest.TestCase):
    def test_security_model(self):
        text = between(SECURITY, "**A member's own AI**", "Contracts: `tests/member_ai_contract.rs`")
        for words in ("n `main` since 24 December", "Nobody is given its key, the keeper included", "password from the last two minutes",
                      "the owner and admins included", "at every renewal and at every call", "missing or cannot be read",
                      "Allow never switches an AI on", "can turn that off and not on", "A guest never calls it",
                      "calls the owner's bots only after the owner switched that on", "There is no un-retire", "whoever runs the server", "503",
                      "Settings › My AI", "decides nothing", "/uploads", "Behind a proxy that hides the name"):
            self.assertIn(words, text)
        self.assertNotRegex(text, r"(?i)\bno AI\b")

    def test_the_file(self):
        text = between(BACKUP, "- `bot_requests.json` in the data directory", "- The bot log (`bot_audit.jsonl`)")
        for words in ("Never remove it", "every bot is refused", "`wake`", "refuses **every** bot with 503", "`channelId` is `@`",
                      "work for nobody", "`member_ai_placement`", "Not rehearsed"):
            self.assertIn(words, text)
        self.assertIn("bot_requests.json", words_of("docs/architecture/INSTANCE_RECOVERY_INVENTORY.md"))

    def test_the_user_page_and_the_status(self):
        text = between("docs/features/AI_CONNECTIONS.md", "## A member's own AI account", "## Limits")
        for words in ("Settings › My AI", "While a request is open the member can take it back", "only its keeper, with their password", "at first only the keeper", "the same on every Wabi server"):
            self.assertIn(words, text)
        status = between("docs/PROJECT_STATUS.md", "**Members' own AIs:", "**AIs that answer each other")
        for words in ("n `main` since 24 December", "live since 26 December", "never used with a real AI", "Settings › My AI", "not on a real phone"):
            self.assertIn(words, status)

    def test_every_event_of_the_log_is_listed(self):
        """The list next to the code is what a reader of the log goes by."""
        source = ROOT / "core/crates/wabi-server/src"
        listed = (source / "bot_policy.rs").read_text(encoding="utf-8")
        for path in source.glob("api/member_ai*.rs"):
            for event in re.findall(r'AuditEvent::new\(\w+, "(\w+)"\)', path.read_text(encoding="utf-8")):
                self.assertIn(f"`{event}`", listed, path.name)


if __name__ == "__main__":
    unittest.main()
