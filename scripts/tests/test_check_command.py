"""`node scripts/check.mjs` is the one command for every check (docs/testing/RUN_THE_CHECKS.md)."""

import pathlib
import re
import subprocess
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
SOURCE = (ROOT / 'scripts/check.mjs').read_text(encoding='utf-8')


def run(*arguments):
    return subprocess.run(['node', 'scripts/check.mjs', *arguments], cwd=ROOT, capture_output=True, text=True, timeout=60)


class CheckCommandTest(unittest.TestCase):
    def test_the_guide_and_the_command_name_the_same_checks(self):
        listed = [line.split()[0] for line in run('--list').stdout.splitlines()]
        guide = (ROOT / 'docs/testing/RUN_THE_CHECKS.md').read_text(encoding='utf-8')
        self.assertEqual(re.findall(r'^\| `([a-z-]+)` \|', guide, re.M), listed)

    def test_every_test_step_of_the_github_jobs_is_in_it(self):
        # As words, because the command holds its arguments as a list.
        code = re.sub(r'^\s*//.*$|/\*\*.*?\*/|\s//.*$', '', SOURCE, flags=re.M)
        words = ' '.join(re.findall(r"'([^'\n]*)'", code))
        workflow = ''.join((ROOT / '.github/workflows' / name).read_text(encoding='utf-8') for name in ('ci.yml', 'server-checks.yml', 'frontend-checks.yml'))
        # GitHub runs the tests of `cargo test --workspace` with nextest, and the examples in the documentation after it.
        workflow = workflow.replace('cargo nextest run --locked --workspace', 'cargo test --locked --workspace').replace('--workspace --doc --exclude engineioxide', '--workspace')
        steps = re.findall(r'(?:run:|^ {10}) *(?:cd frontend && )?(?:TZ=\S+ )?((?:python3 |bun |cargo test|node scripts/check)[^\n|]*)', workflow, re.M)
        left_out = ('npm_audit_gate', 'toolchain-fingerprint', 'authority-')  # network, version of Bun, own servers
        missing = []
        for step in steps:
            step = re.sub(r"['\"\\]", '', step).replace(' --json', '').strip()
            if any(name in step for name in left_out) or '$' in step:
                continue
            wanted = [word for word in step.split() if word != '--locked']
            if not all(word in words.split() for word in wanted):
                missing.append(step)
        self.assertGreater(len(steps), 8, 'the steps were found')
        self.assertEqual(missing, [])

    def test_every_file_it_starts_is_there(self):
        for name in re.findall(r"'((?:scripts|src)/[^' ]+\.(?:py|mjs|ts))'", SOURCE):
            self.assertTrue((ROOT / name).exists() or (ROOT / 'frontend' / name).exists(), name)

    def test_a_name_it_does_not_know_and_a_failure_are_not_a_pass(self):
        wrong = run('nonsense')
        self.assertEqual(wrong.returncode, 2)
        self.assertIn('no check called nonsense', wrong.stderr)
        self.assertRegex(SOURCE, r'process\.exit\(failed \? 1 : 0\)')

    def test_the_old_name_leads_here(self):
        self.assertIn('check.mjs', (ROOT / 'scripts/ci.sh').read_text(encoding='utf-8'))


if __name__ == '__main__':
    unittest.main()
