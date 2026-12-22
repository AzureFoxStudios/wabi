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
SELF_HOST = ROOT / 'docs' / 'deployment' / 'SELF-HOST-GUIDE.md'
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


def restore_step_7(text):
    _, _, section = text.partition('## Restore onto a clean Authority')
    for unit in units(section):
        if unit.startswith('7. '):
            return unit
    raise AssertionError('no step 7 in "Restore onto a clean Authority"')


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

    def test_step_7_gives_rootless_podman_its_own_line(self):
        self.assertIn('podman unshare', restore_step_7(self.text))

    def test_root_fallback_names_the_data_directory(self):
        step = restore_step_7(self.text)
        self.assertNotIn('repeat step 5 for `data/jwt_secret`', step)
        self.assertIn('chown -R', step)
        self.assertIn('signed-out-on-restore', step)
        self.assertIn('.jwt_secret-', step)

    def test_marker_carried_by_archive_and_not_to_be_deleted(self):
        plain = next(u for u in units(self.text) if u.startswith('A plain restore signs everyone out'))
        index = units(self.text).index(plain)
        following = units(self.text)[index + 1]
        self.assertIn('signed-out-on-restore', following)
        self.assertIn('first start', following)
        self.assertIn('do not delete the marker', following)

    def test_self_host_guide_names_the_sign_out_as_the_cause_for_lore_tokens(self):
        text = ' '.join(SELF_HOST.read_text().split())
        self.assertIn('its first start signs every account out', text)


if __name__ == '__main__':
    unittest.main()
