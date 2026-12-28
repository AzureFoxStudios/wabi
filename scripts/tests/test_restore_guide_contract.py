"""The restore guide's sign-in key step can be followed by Docker and rootless
Podman operators (task r8c3-docs-restore-step-builds-and-fits-podman).

This proves the words are in the guide, not that the commands work. The build
from a fresh checkout was tried by hand (see the commit message); rootless
Podman was checked by reading docker-compose.yml only.
"""
import pathlib
import re
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
GUIDE = ROOT / 'docs' / 'deployment' / 'BACKUP_AND_RECOVERY.md'
DOCKERFILE = ROOT / 'core' / 'crates' / 'wabi-server' / 'Dockerfile'
TOOLCHAIN = ROOT / 'rust-toolchain.toml'

BUILD = '--bin wabi-instance-snapshot'


def units(text):
    """Paragraphs, with each numbered list item counted as its own step."""
    result = []
    for block in re.split(r'\n\s*\n', text):
        current = []
        for line in block.splitlines():
            if re.match(r'^\d+\. ', line) and current:
                result.append('\n'.join(current))
                current = []
            current.append(line)
        if current:
            result.append('\n'.join(current))
    return result


class RestoreGuideContractTest(unittest.TestCase):
    def setUp(self):
        self.text = GUIDE.read_text()

    def test_every_tool_build_creates_frontend_build_first_and_names_toolchain(self):
        channel = re.search(r'channel\s*=\s*"([^"]+)"', TOOLCHAIN.read_text()).group(1)
        image = re.search(r'^FROM (\S*rust:\S+) AS rust-builder', DOCKERFILE.read_text(), re.M).group(1)
        builds = [unit for unit in units(self.text) if BUILD in unit]
        self.assertGreaterEqual(len(builds), 2, 'expected the tool paragraph and step 7')
        for unit in builds:
            with self.subTest(unit=unit[:60]):
                self.assertIn('mkdir -p frontend/build', unit)
                self.assertLess(unit.index('mkdir -p frontend/build'), unit.index(BUILD))
                for name in ('rust-toolchain.toml', channel, 'pkg-config', 'libssl-dev', image):
                    self.assertIn(name, unit)


if __name__ == '__main__':
    unittest.main()
