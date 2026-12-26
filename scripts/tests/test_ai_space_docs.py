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

    def test_who_may_call_which_ai_is_written_down(self):
        text = read("docs/SECURITY-MODEL.md")
        for words in [
            "other AIs of the same member while `myOtherAis` is on (at first it is)",
            "members' AIs only while `memberAisWakeOwnerBots` is on (at first off)",
            "In chat** a marked bot answers only that member, the AIs they keep, and other bots marked for them",
            "answers of all bots together that lead back to one person's message (10)",
            "(10), posts of one bot in one room (6) and on the whole server (30) in a minute",
            "A bot's first answer to a person's message meets none of them",
            "Its second to fifth are held to all but the wait for a person",
            "Posts without a call are not limited, but all posts are counted",
            "When `bot_wake` or its file cannot be read, no AI answers another",
            "After a restart no bot message from before it can be answered by another bot",
            "A guest never calls it", "`wake_settings_changed`", "`ai_space_closed`", "`ai_space_opened`",
        ]:
            self.assertIn(words, text)
        for path in ["docs/PROJECT_STATUS.md", "docs/features/AI_CONNECTIONS.md", "docs/features/PROJECT_ASSISTANT.md", "docs/SECURITY-MODEL.md"]:
            self.assertNotRegex(read(path), r"\*\*no screen yet\*\*|there is no screen yet|page where a member (asks for|runs)[^.]*not built")

    def test_the_usual_values_are_those_of_the_server(self):
        source = "core/crates/wabi-server/src/"
        self.assertIn('"ownerBotsWakeEachOther": true, "memberAisWakeOwnerBots": false', read(source + "api/admin.rs"))
        self.assertIn("my_other_ais: true, people: false, other_members_ais: false", read(source + "member_ai_wake.rs"))
        self.assertIn("chain_depth: 10, floor_posts: 10, room_posts_per_minute: 6, server_posts_per_minute: 30", read(source + "bot_conversation.rs"))


if __name__ == "__main__":
    unittest.main()
