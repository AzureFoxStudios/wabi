import pathlib
import re
import unittest

WORKFLOWS = pathlib.Path(__file__).resolve().parents[2] / '.github' / 'workflows'


def every_push():
    """{'ci.yml/scripts': its lines without comments, ...} for the workflows that look at the whole project."""
    jobs = {}
    for name in ('build.yml', 'ci.yml', 'frontend-checks.yml', 'server-checks.yml'):
        _, _, text = (WORKFLOWS / name).read_text().partition('\njobs:\n')
        for block in re.split(r'^(?=  [a-z][\w-]*:\n)', text, flags=re.M)[1:]:
            lines = [line for line in block.splitlines() if not line.lstrip().startswith('#')]
            jobs[f'{name}/{lines[0].strip(" :")}'] = '\n'.join(lines)
    return jobs


class TestsSideBySideTest(unittest.TestCase):
    """Until December 2026 one job of ci.yml did all of this in a row and took 29 minutes."""

    def where(self, command):
        return [job for job, lines in every_push().items() if command in lines]

    def test_the_rust_tests_do_not_wait_for_the_script_tests(self):
        self.assertEqual(self.where("unittest discover -s scripts/tests -p 'test_*.py'"), ['ci.yml/scripts'])
        self.assertEqual(self.where('cargo nextest run --locked --workspace'), ['server-checks.yml/test'])

    def test_the_examples_in_the_documentation_run_too(self):
        # nextest does not run them, `cargo test` did.
        self.assertIn('server-checks.yml/test', self.where('cargo test --locked --workspace --doc'))

    def test_the_frontend_tests_and_the_type_check_run_once(self):
        for command in ('bun test --isolate src/lib', 'bun run check'):
            with self.subTest(command=command):
                self.assertEqual(self.where(command), ['frontend-checks.yml/frontend-checks'])
        # ci.yml calls them for pull requests and for main. It does not run for a release tag or by
        # hand, so build.yml calls them there and only there: the release waits for them.
        self.assertEqual(self.where('uses: ./.github/workflows/frontend-checks.yml'), ['build.yml/frontend-checks', 'ci.yml/frontend-checks'])
        self.assertIn("if: startsWith(github.ref, 'refs/tags/') || github.event_name == 'workflow_dispatch'", every_push()['build.yml/frontend-checks'])

    def test_the_rust_job_compiles_the_workspace_once(self):
        # Building the tests compiles all that `cargo check` does, and leaves target/debug/wabi-server
        # behind for the smoke checks. Another selection of packages would compile it again.
        commands = re.findall(r'\bcargo (?:nextest run|\w+)[^\n]*', every_push()['server-checks.yml/test'])
        self.assertEqual(len(commands), 2, commands)
        for command in commands:
            self.assertIn(' --locked --workspace', command)


if __name__ == '__main__':
    unittest.main()
