"""The docs promise about human spaces only what the server does.

This checks that the words are there and that certain claims are not. The Rust
contract tests check that the words are true.
"""
import pathlib
import re
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
CHECKED = [
    "docs/architecture/POLICY_SYSTEM.md",
    "docs/SECURITY-MODEL.md",
    "docs/features/PROJECT_ASSISTANT.md",
    "docs/deployment/BACKUP_AND_RECOVERY.md",
]
CLAIMS = re.compile(
    r"human spaces? (is|are) (private|encrypted)|AI-free|no AI can|no AI here"
    r"|cannot see what people wrote while it was closed",
    re.IGNORECASE,
)
ALLOWED = re.compile(r"private (dms|chats)( and groups)?|not private|not encrypted", re.IGNORECASE)


def false_claims(text):
    """Paragraphs about human spaces that claim more than the server does."""
    found = []
    for paragraph in re.split(r"\n\s*\n", text):
        flat = " ".join(paragraph.split())
        if not re.search("human[- ]space", flat, re.IGNORECASE):
            continue
        rest = ALLOWED.sub("", flat)
        if CLAIMS.search(flat) or re.search(r"\b(private|encrypted)\b", rest, re.IGNORECASE):
            found.append(flat[:200])
    return found


def read(path):
    return " ".join((ROOT / path).read_text(encoding="utf-8").split())


class AiSpaceDocs(unittest.TestCase):
    def test_the_checker_knows_a_false_claim(self):
        self.assertTrue(false_claims("A human space is private."))
        self.assertTrue(false_claims("In a human space chat is encrypted."))
        self.assertFalse(false_claims("Private DMs and groups can never be a human space."))
        self.assertFalse(false_claims("A human space is not private from whoever runs the server."))

    # GOOD TEST. Caught: a security document said two opposite things about private rooms. Fixed
    #   in 28a346489.
    def test_no_doc_claims_too_much(self):
        for path in CHECKED:
            self.assertEqual(false_claims((ROOT / path).read_text(encoding="utf-8")), [], path)

    def test_the_limits_are_written_down(self):
        text = read("docs/SECURITY-MODEL.md")
        for words in [
            "AI account", "people's own tools", "`/uploads` links", "untagged files", "whoever runs the server",
            "When a room opens to AI accounts again, they still cannot read the chat messages, forum threads, "
            "forum posts and reactions written while it was a human space; wiki pages, cards, gallery works, "
            "whiteboards, incidents, notes, Lore files and files become readable to them.",
        ]:
            self.assertIn(words, text)

    def test_the_settings_and_the_strict_side_are_written_down(self):
        text = read("docs/architecture/POLICY_SYSTEM.md")
        for words in ["ai_spaces.json", "admins may mark rooms", '"AI space" until the owner changes it',
                      "cannot be read means every community room is a human space for AI accounts"]:
            self.assertIn(words, text)
        for path in ["docs/deployment/BACKUP_AND_RECOVERY.md", "docs/architecture/INSTANCE_RECOVERY_INVENTORY.md"]:
            self.assertIn("ai_spaces.json", read(path))


if __name__ == "__main__":
    unittest.main()
