"""The docs say what the bot log setting hides, and what stays readable."""
import pathlib
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]


def read(path):
    return " ".join((ROOT / path).read_text(encoding="utf-8").split())


class BotActivityLogDocs(unittest.TestCase):
    def test_security_model(self):
        text = read("docs/SECURITY-MODEL.md")
        part = text[text.index("**Bot audit log.**"):text.index("**Owner protections**")]
        for words in ("bot_activity_log", "keepPrivateChatIds", "privateChat", "bot_audit.jsonl", "Whoever runs the machine", "earlier entries"):
            self.assertIn(words, part)
        for claim in ("not recorded", "not stored", "not written"):
            self.assertNotIn(claim, part)

    def test_other_docs(self):
        self.assertIn("privateChat: true", read("docs/features/PROJECT_WORKSPACE.md"))
        self.assertIn("bot_activity_log", read("docs/deployment/BACKUP_AND_RECOVERY.md"))
        lines = (ROOT / "docs/architecture/INSTANCE_RECOVERY_INVENTORY.md").read_text(encoding="utf-8").splitlines()
        self.assertTrue(any("bot_audit.jsonl" in line and "private chat" in line for line in lines))
        for path in ("docs/plans/2026-12-08-authorization-adjudication.md", "docs/audits/2026-12-authorization-adjudication.md"):
            self.assertIn("bot_activity_log", read(path))
            self.assertNotIn("still lists the chat id of each post", read(path))


if __name__ == "__main__":
    unittest.main()
