import pathlib
import re
import shutil
import subprocess
import tempfile
import textwrap
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
CI = ROOT / '.github' / 'workflows' / 'ci.yml'
SERVER = CI.with_name('server-checks.yml')

CONNECTOR = CI.with_name('project-plugin-checks.yml')
CODEQL = CI.with_name('codeql.yml')
CODEQL_CONFIG = ROOT / '.github' / 'codeql' / 'codeql-config.yml'

CHECKOUT = 'actions/checkout@11d5960a326750d5838078e36cf38b85af677262'
RUST = 'dtolnay/rust-toolchain@633c1125191e55c620c8ae7d364073c0ead621c1'
NODE = 'actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020'


def job_blocks(workflow):
    """Split a workflow into {job_name: text} without needing a YAML parser."""
    text = workflow.read_text()
    _, _, jobs = text.partition('\njobs:\n')
    blocks, name, lines = {}, None, []
    for line in jobs.splitlines():
        match = re.match(r'^  ([A-Za-z0-9_-]+):\s*$', line)
        if match:
            if name:
                blocks[name] = '\n'.join(lines)
            name, lines = match.group(1), []
        elif name:
            lines.append(line)
    if name:
        blocks[name] = '\n'.join(lines)
    return blocks


def step_script(block, command):
    """The commands of the one step in a job that runs this command."""
    steps = [step for step in re.split(r'\n(?=      - )', block) if command in step]
    if len(steps) != 1:
        raise AssertionError(f'{len(steps)} steps run {command!r}')
    _, _, run = steps[0].partition('\n        run:')
    first, _, rest = run.partition('\n')
    # The next step's comment may follow; bash skips it.
    return textwrap.dedent(rest) if first.strip() == '|' else first.strip()


class CiWorkflowJobsTest(unittest.TestCase):
    def assertPinnedLikeTestJob(self, block, pins=(CHECKOUT, RUST, NODE)):
        self.assertIn('runs-on: ubuntu-latest', block)
        for pinned in pins:
            self.assertIn(pinned, block)

    # GOOD TEST. Caught: no job ran a new Lore test file. Fixed in a583f348d.
    def test_features_full_job_compiles_lore_and_full_feature_set(self):
        block = job_blocks(SERVER).get('features-full')
        self.assertIsNotNone(block, 'server-checks.yml has no features-full job')
        self.assertPinnedLikeTestJob(block)
        build = block.index('STATIC_BUILD=1 npm run build')
        check = 'cargo check --locked -p wabi-server --features full'
        test = 'cargo test --locked -p wabi-server --features wabi-lore --lib -- lore'
        self.assertIn(check, block)
        self.assertIn(test, block)
        integration = 'cargo test --locked -p wabi-server --features wabi-lore "${tests[@]}"\n'
        self.assertIn(integration, block, 'features-full must run the feature-gated Lore integration tests')
        self.assertIn('tests+=(--test "$(basename "$file" .rs)")', block)
        self.assertIn('core/crates/wabi-server/tests/lore_*.rs', block)
        # Every test file with something behind the feature is in that loop: an
        # ordinary run compiles those tests to nothing and still says "ok".
        loop = re.search(r'for file in ((?:.|\\\n)*?); do', block).group(1).replace('\\\n', ' ').split()
        run = {path for pattern in loop for path in ROOT.glob(pattern)}
        gated = {path for path in (ROOT / 'core/crates/wabi-server/tests').glob('*.rs')
                 if re.search(r'cfg!?\([^\n]*feature = "wabi-lore"', path.read_text())}
        self.assertEqual({path.name for path in gated - run}, set(), 'Lore tests that no job runs')
        # rust-embed needs frontend/build before the server crate compiles.
        self.assertLess(build, block.index(check))
        self.assertLess(build, block.index(test))

    def test_power_loss_job_runs_ignored_crash_injection_tests(self):
        block = job_blocks(SERVER).get('power-loss')
        self.assertIsNotNone(block, 'server-checks.yml has no power-loss job')
        self.assertPinnedLikeTestJob(block, (CHECKOUT, RUST))  # wabidb needs no Node
        self.assertIn(
            'cargo test --locked -p wabidb --features test-harness --lib tests::power_loss -- --ignored',
            block,
        )

    def test_script_tests_stop_by_themselves_when_powershell_is_missing(self):
        # Without PowerShell the tests of setup-forWindows.ps1 are skipped, and
        # the step would still pass. An empty WABI_TEST_PWSH counts as not set.
        tests = "python3 -m unittest discover -s scripts/tests -p 'test_*.py'"
        script = step_script(job_blocks(CI)['scripts'], tests)
        for has_pwsh in (True, False):
            with self.subTest(has_pwsh=has_pwsh), tempfile.TemporaryDirectory() as tmp:
                tools = pathlib.Path(tmp)
                stand_ins = {'python3': '#!/bin/sh\necho "tests run with ${WABI_TEST_PWSH:-nothing}"\n'}
                if has_pwsh:
                    stand_ins['pwsh'] = '#!/bin/sh\n'
                for name, text in stand_ins.items():
                    (tools / name).write_text(text)
                    (tools / name).chmod(0o755)
                # The way GitHub runs a step.
                done = subprocess.run([shutil.which('bash'), '-e', '-c', script], cwd=tmp, env={'PATH': tmp},
                                      capture_output=True, text=True, timeout=60)
                if has_pwsh:
                    self.assertEqual((done.returncode, done.stdout), (0, f'tests run with {tools / "pwsh"}\n'))
                else:
                    self.assertNotEqual(done.returncode, 0)
                    self.assertIn('pwsh', done.stdout)
                    self.assertNotIn('tests run', done.stdout)

    def test_existing_jobs_still_present(self):
        self.assertTrue({'scripts', 'supply-chain', 'change-note', 'frontend-checks'} <= set(job_blocks(CI)))
        self.assertTrue({'container-install', 'test'} <= set(job_blocks(SERVER)))

    def test_browser_checks_get_the_tools_and_the_server_they_need(self):
        workflow = CI.with_name('core-browser-smokes.yml').read_text()
        _, _, job = workflow.partition('    name: Every other browser check\n')
        scripts = {path.name: path.read_text() for path in (ROOT / 'frontend' / 'scripts').glob('*browser-smoke.mjs')}
        scripts['signed-in-page.mjs'] = (ROOT / 'frontend' / 'scripts' / 'signed-in-page.mjs').read_text()
        if any("'ffmpeg'" in text for text in scripts.values()):
            install = job.find('install -y --no-install-recommends ffmpeg')
            self.assertGreater(install, 0, "a check needs ffmpeg, which GitHub's machines do not have")
            self.assertLess(install, job.index('run-browser-checks.mjs'))
        # A check that serves the whole app without browser-check-setup.mjs watches files, and the
        # check next to it then reloads its page in the middle of a click.
        own_server = re.compile(r"import\s*\{[^}]*createServer[^}]*\}\s*from\s*['\"]vite['\"]")
        watching = [name for name, text in scripts.items() if own_server.search(text) and 'configFile' not in text]
        self.assertEqual(watching, [])

    def test_connector_workflow_runs_every_node_test_file_and_starts_when_they_change(self):
        triggers, _, jobs = CONNECTOR.read_text().partition('\njobs:\n')
        tests = sorted(p.relative_to(ROOT).as_posix() for p in ROOT.glob('scripts/tests/wabi-project-*.test.mjs'))
        self.assertGreaterEqual(len(tests), 3)
        for test in tests:
            self.assertRegex(jobs, r'run: node --test .*' + re.escape(test))
            self.assertEqual(triggers.count(f"- '{test}'"), 2, f'{test} must start the pull request and the push run')

    def test_security_scanner_leaves_out_test_folders_and_nothing_else(self):
        self.assertIn('config-file: ./.github/codeql/codeql-config.yml', CODEQL.read_text())
        settings = [line for line in CODEQL_CONFIG.read_text().splitlines() if line and not line.startswith('#')]
        # Two settings only: no query switched off, no "paths" that would narrow the scan.
        self.assertEqual([line.split(':')[0] for line in settings if not line.startswith(' ')], ['name', 'paths-ignore'])
        ignored = [line.removeprefix('  - ') for line in settings if line.startswith(' ')]
        self.assertTrue(ignored)
        for folder in ignored:
            with self.subTest(folder=folder):
                self.assertRegex(folder, r'^[A-Za-z0-9_./-]+$', 'name one folder, no wildcard')
                self.assertEqual(folder.split('/')[-1], 'tests')
                self.assertTrue((ROOT / folder).is_dir(), 'this folder is gone: take its line out')


if __name__ == '__main__':
    unittest.main()
