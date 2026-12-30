import pathlib
import re
import unittest

WORKFLOWS = pathlib.Path(__file__).resolve().parents[2] / '.github' / 'workflows'
SUITE = re.compile(r'^\s*(?:run: )?cargo test\b.*--workspace\b', re.M)
RELEASE_OR_BY_HAND = "if: startsWith(github.ref, 'refs/tags/') || github.event_name == 'workflow_dispatch'"


def suite_steps():
    """(workflow, step) for every step that runs the tests of the whole Rust workspace."""
    return [(path.name, step) for path in sorted(WORKFLOWS.glob('*.yml'))
            for step in re.split(r'\n(?=      - )', path.read_text()) if SUITE.search(step)]


class OneRustSuiteTest(unittest.TestCase):
    """The whole Rust suite takes a machine 17 minutes. Until December 2026 two jobs ran it for
    every push, and in 14 of 25 failures the two disagreed about the same code."""

    def test_a_pull_request_and_main_run_it_once(self):
        always = [name for name, step in suite_steps() if RELEASE_OR_BY_HAND not in step]
        self.assertEqual(always, ['server-checks.yml'])

    def test_a_release_candidate_is_still_built_only_after_it(self):
        # server-checks.yml does not run for a tag, and the release job waits for build-server.
        self.assertIn('build.yml', [name for name, step in suite_steps() if RELEASE_OR_BY_HAND in step])
        self.assertNotRegex((WORKFLOWS / 'server-checks.yml').read_text(), r'\n    tags:')
        self.assertRegex((WORKFLOWS / 'build.yml').read_text(), r'\n  release:\n(?:    .*\n)*?    needs: \[build-server\b')


if __name__ == '__main__':
    unittest.main()
