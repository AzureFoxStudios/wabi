"""The guides say who can open a file, what a signed link is, and what does not stop one.

This checks that the words are there and that certain claims are not. That they are true is
checked by the server's upload_link_contract and by whoever reviews a change.
"""
import pathlib
import re
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]


def read(path):
    return " ".join((ROOT / path).read_text(encoding="utf-8").replace("**", "").split())


def section(path, heading, end="\n## "):
    text = (ROOT / path).read_text(encoding="utf-8")
    start = text.index(heading)
    return " ".join(text[start:text.index(end, start + len(heading))].replace("**", "").split())


class UploadLinkDocs(unittest.TestCase):
    def setUp(self):
        self.security = section("docs/SECURITY-MODEL.md", "## Who can open an uploaded file")
        self.privacy = read("docs/PRIVACY_STANCE.md")

    def test_the_numbers_are_those_of_the_server(self):
        code = (ROOT / "core/crates/wabi-server/src/upload_links.rs").read_text(encoding="utf-8")
        low, high, usual = (re.search(rf"LINK_HOURS_{name}: u64 = (\d+);", code)[1] for name in ("MIN", "MAX", "DEFAULT"))
        self.assertIn("GUEST_LINK_SECONDS_MAX: i64 = 24 * 3600;", code)
        for text in (self.security, self.privacy):
            self.assertIn(f"{low} to {high} hours, {usual} unless changed", text)
            self.assertRegex(text, r"a guest's 24 (hours )?at most")
            self.assertIn("at least half of", text)

    def test_the_security_model_says_what_does_and_does_not_end_a_link(self):
        for words in ("for whoever holds it", "simply runs out without a sign-out", "guest access closes", "used a second time",
                      "length of a link protects nothing", "No room membership is checked", "Authorization: Bot", "is advice",
                      "icon and banner", "Whoever runs the machine can still read it", "nobody independent has checked", "?lk=0"):
            self.assertIn(words, self.security)
        self.assertIn("A signed link works for whoever holds it", self.privacy)
        self.assertIn("room membership is not checked", self.privacy)

    def test_nothing_is_promised_that_does_not_hold(self):
        for text in (self.security, self.privacy):
            for claim in ("hidden from the operator", "hidden from whoever runs", "erased from the disk when", "verified end-to-end"):
                self.assertNotIn(claim, text)

    def test_erasing_is_told_with_its_limits(self):
        erasing = section("docs/SECURITY-MODEL.md", "### Erasing the files of a deleted message")
        for words in ("off on every server until the owner turns it on", "chosen by the agent; the owner can change them",
                      "What those rules cannot see they cannot protect", "in backups", "Reopening a report brings nothing back",
                      "For a private chat no room is written", "files closed before the rule was on"):
            self.assertIn(words, erasing)
        backup = read("docs/deployment/BACKUP_AND_RECOVERY.md")
        for words in ("A backup keeps what is erased later", "Restore the database and the uploads folder from the same backup"):
            self.assertIn(words, backup)

    def test_the_helper_guides_know_signed_links(self):
        boosters = section("docs/deployment/VOLUNTEER_BOOSTERS.md", "### With signed file links")
        for words in ("plain address", "?lk=0", "needs no link", "never sent to the other person's device"):
            self.assertIn(words, boosters)
        cache = read("docs/deployment/REGIONAL_UPLOAD_CACHE.md")
        for words in ("?lk=0", "gets no cached bytes"):
            self.assertIn(words, cache)


if __name__ == "__main__":
    unittest.main()
