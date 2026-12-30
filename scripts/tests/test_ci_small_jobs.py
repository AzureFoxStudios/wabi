import pathlib
import re
import unittest

WORKFLOWS = pathlib.Path(__file__).resolve().parents[2] / '.github' / 'workflows'
SERVER_TESTS = re.compile(r'cargo test (?:--locked )?-p wabi-server\b.*')


class SmallJobsTest(unittest.TestCase):
    """These jobs compiled the server two or three times one after the other, with cores idle."""

    def test_the_server_tests_of_a_job_are_compiled_together_first(self):
        for name in ('server-checks.yml', 'payments-acceptance.yml', 'office-workspace-checks.yml'):
            commands = SERVER_TESTS.findall((WORKFLOWS / name).read_text())
            self.assertGreater(len(commands), 2, name)
            self.assertIn('--no-run', commands[0], name)
            for command in commands[1:]:
                self.assertNotIn('--no-run', command, name)
                # The same features, or Cargo compiles the server once more.
                features = [re.findall(r'--features (\S+)', text) for text in (commands[0], command)]
                self.assertEqual(*features, name)

    def test_no_job_compiles_a_tool_that_is_published(self):
        for path in sorted(WORKFLOWS.glob('*.yml')):
            self.assertNotRegex(path.read_text(), r'(?m)^\s*(?:run: )?cargo install\b', path.name)

    def test_a_downloaded_tool_is_checked_before_it_runs(self):
        for name, checksum, unpacked, runs in (
            ('ci.yml', 'CARGO_DENY_SHA256', 'tar -xzf "$RUNNER_TEMP/cargo-deny', 'check advisories licenses sources'),
            ('server-checks.yml', 'SHA256', 'tar -xzf "$archive"', 'cargo nextest run'),
        ):
            text = (WORKFLOWS / name).read_text()
            self.assertRegex(text, rf' {checksum}: [0-9a-f]{{64}}\n', name)
            order = [text.index(part) for part in ('releases/download/', 'sha256sum --check --strict', unpacked, runs)]
            self.assertEqual(order, sorted(order), name)


if __name__ == '__main__':
    unittest.main()
