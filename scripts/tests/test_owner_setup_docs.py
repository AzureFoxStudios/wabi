"""The docs say what the first-time set-up, the guest switch and a room delete really do.

This checks that the words are there and that certain claims are not. The Rust contract tests and
the app's tests check that they are true.
"""
import json
import pathlib
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
FIXTURES = ROOT / "core/crates/wabi-server/tests/fixtures"


def read(path):
    return " ".join((ROOT / path).read_text(encoding="utf-8").split())


def section(path, heading, end):
    text = (ROOT / path).read_text(encoding="utf-8")
    start = text.index(heading)
    return " ".join(text[start:text.index(end, start + len(heading))].split())


class GuestOpeningDocs(unittest.TestCase):
    def test_nobody_reads_that_an_admin_switches_guests_on(self):
        for path in ("docs/deployment/INSTALL.md", "docs/deployment/SELF-HOST-GUIDE.md"):
            text = read(path)
            self.assertNotIn("owner or an admin switches them on", text)
            self.assertNotIn("owner or an admin turns them on", text)
            self.assertIn("turn guest access on", text)
        security = read("docs/SECURITY-MODEL.md")
        self.assertNotIn("Any admin, not only the owner, can change the setting", security)
        for words in ("guest_access_opening", "end raid mode early"):
            self.assertIn(words, security)
        self.assertIn("unless the owner allowed admins", read("docs/deployment/MODERATION_POLICY_RECOVERY.md"))

    def test_the_backup_guide_names_both_new_settings_and_going_back(self):
        guests = section("docs/deployment/BACKUP_AND_RECOVERY.md", "## Who may turn guest access on", "\n## ")
        for words in ("guest_access_opening", "Going back to an older version", "every admin can turn guest access on again"):
            self.assertIn(words, guests)
        center = section("docs/deployment/BACKUP_AND_RECOVERY.md", "## Server Center arrival", "\n## ")
        for words in ("ownerSetupPending", "once more", "Going back to an older version"):
            self.assertIn(words, center)


class SetupDocs(unittest.TestCase):
    def setUp(self):
        self.text = section("docs/architecture/POLICY_SYSTEM.md", "### Set-up walkthrough", "\n## ")

    def test_it_is_described_with_its_limits(self):
        for words in ("ownerSetupPending", "owner-setup/done", "Review set-up choices", "server_rules_owner_strict.json",
                      "It does not cover every rule", "whoever runs the server machine", "settings file"):
            self.assertIn(words, self.text)

    def test_every_default_that_is_not_the_strictest_is_named(self):
        fresh = {rule["id"]: rule["default"] for rule in json.loads((FIXTURES / "server_rules_fresh.json").read_text())["rules"]}
        strict = json.loads((FIXTURES / "server_rules_owner_strict.json").read_text())
        names = {
            "call_helper_machines": "Call helper machines", "report_handling": "Reports",
            "word_filters_for_admins": "Word filters on what admins write",
            "guest_profile_images": "Guests' own picture and banner",
            "ai_spaces_default": "Rooms without their own AI setting",
            "ai_space_marking": "Who may mark rooms as human or AI spaces",
            "bot_blob_downloads": "Bot downloads by fingerprint",
        }
        self.assertEqual({rule for rule, value in strict.items() if fresh[rule] != value}, set(names))
        for name in names.values():
            self.assertIn(f"| {name} |", self.text)
        for claim in ("strict defaults", "defaults are strict", "hidden from whoever runs"):
            self.assertNotIn(claim, self.text)


class RoomDeleteDocs(unittest.TestCase):
    def test_what_stays_is_said(self):
        overview = (ROOT / "docs/architecture/overview.md").read_text(encoding="utf-8")
        self.assertLess(overview.index("## 6. Retention & privacy"), overview.index("### Deleting a room"))
        text = section("docs/architecture/overview.md", "### Deleting a room", "\n## ")
        for words in ("channel_deleted", "backups", "/uploads", "/api/blobs", "cannot be kept"):
            self.assertIn(words, text)
        for claim in ("erased", "permanently deleted"):
            self.assertNotIn(claim, text)


if __name__ == "__main__":
    unittest.main()
