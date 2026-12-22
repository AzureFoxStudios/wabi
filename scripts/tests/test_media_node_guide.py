"""The operator guide has what the Media Node's refusals send the operator to.

The node refuses a job of another community and tells the operator to read
section 4a of the guide. These tests read text: they show that the section and
its steps are there, not that the documented container commands work.
"""

import importlib.util
from pathlib import Path
import unittest

ROOT = Path(__file__).resolve().parents[2]
GUIDE = ROOT / "docs" / "deployment" / "SHARED_MEDIA_NODE_SETUP.md"
SERVER_SOURCE = ROOT / "core" / "crates" / "wabi-server" / "src"
SPEC = importlib.util.spec_from_file_location(
    "wabi_media_node_for_guide", ROOT / "scripts" / "wabi-media-node.py")
assert SPEC and SPEC.loader
media_node = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(media_node)

HEADING = "## 4a. Community binding\n"


def flat(text: str) -> str:
    """The text with every run of whitespace collapsed to one space."""
    return " ".join(text.split())


class MediaNodeGuideTest(unittest.TestCase):
    def test_the_refusals_point_at_a_section_the_guide_has(self):
        for refusal in (media_node.OTHER_COMMUNITY_REFUSAL, media_node.SHARED_COMMUNITY_REFUSAL):
            self.assertIn("docs/deployment/SHARED_MEDIA_NODE_SETUP.md, section 4a", refusal)
        guide = GUIDE.read_text(encoding="utf-8")
        self.assertIn(HEADING, guide)
        section = flat(guide.split(HEADING, 1)[1].split("\n## ", 1)[0])
        # The words an operator searches for, and the three steps.
        for text in ("this pairing is bound to another community", "Stop the controller",
                     "--clear-community", "Start the controller"):
            with self.subTest(text=text):
                self.assertIn(text, section)

    def test_the_log_points_at_the_steps_for_pairing_again(self):
        self.assertEqual(media_node.PAIR_AGAIN_GUIDE, "docs/deployment/SHARED_MEDIA_NODE_SETUP.md, section 4b")
        guide = GUIDE.read_text(encoding="utf-8")
        heading = "## 4b. Pair a Wabi server again\n"
        self.assertIn(heading, guide)
        section = flat(guide.split(heading, 1)[1].split("\n## ", 1)[0])
        for text in ("pairing rejected/revoked", "new `MediaRelay` pairing token", "Stop the controller",
                     "--forget-pairing", "Start the controller", "No copy is kept"):
            with self.subTest(text=text):
                self.assertIn(text, section)

    def test_the_guide_says_whether_the_server_sends_removal_jobs(self):
        """True in both directions: the first server change that queues a removal
        job must change this sentence in the same commit."""
        sources = sorted(SERVER_SOURCE.rglob("*.rs"))
        self.assertTrue(sources, "the server source was not found")
        sent = any(f'"{operation}"' in source.read_text(encoding="utf-8")
                   for source in sources for operation in media_node.REMOVAL_OPERATIONS)
        sentence = "No Wabi server sends these jobs yet"
        guide = flat(GUIDE.read_text(encoding="utf-8"))
        if sent:
            self.assertNotIn(sentence, guide)
        else:
            self.assertIn(sentence, guide)


if __name__ == "__main__":
    unittest.main()
