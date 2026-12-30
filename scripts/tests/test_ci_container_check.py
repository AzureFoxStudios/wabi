import pathlib
import re
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]


class ContainerCheckTest(unittest.TestCase):
    """The install check of a pull request leaves the optimiser out. Nobody else may get such an image."""

    def test_an_image_is_optimised_unless_somebody_asks_otherwise(self):
        dockerfile = (ROOT / 'core/crates/wabi-server/Dockerfile').read_text()
        self.assertRegex(dockerfile, r'\nARG CARGO_PROFILE_RELEASE_OPT_LEVEL=3\nRUN cargo build --locked --release -p wabi-server')
        for name in ('docker-compose.yml', 'docs/deployment/INSTALL.md'):
            self.assertNotIn('OPT_LEVEL', (ROOT / name).read_text(), name)

    def test_only_a_pull_request_asks_for_it(self):
        job = re.search(r'\n  container-install:\n(.*?)\n  [\w-]+:\n', (ROOT / '.github/workflows/server-checks.yml').read_text(), re.S).group(1)
        self.assertIn("CARGO_PROFILE_RELEASE_OPT_LEVEL: ${{ github.event_name == 'pull_request' && '0' || '3' }}\n", job)
        self.assertIn('--build-arg CARGO_PROFILE_RELEASE_OPT_LEVEL ', job)


if __name__ == '__main__':
    unittest.main()
