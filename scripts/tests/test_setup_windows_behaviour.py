"""Runs the .env logic of scripts/setup-forWindows.ps1 under PowerShell 7.

The text checks in test_setup_scripts_call_relay.py stay; these tests run the
script's functions against a temporary folder whenever pwsh is available.
pwsh is found from the WABI_TEST_PWSH environment variable, then on PATH. When
neither is there every test skips with 'pwsh not installed'; when
WABI_TEST_PWSH names something that is not an executable file the tests fail.

They cannot prove how Windows PowerShell 5.1 runs the script (the syntax guard
only refuses forms 5.1 is known to reject), what Docker Compose reads from the
files, or that the server or coturn starts with them. The prompts and the
container check run at the script's top level and are not covered.

A failure message never prints the content of .env: it holds the sign-in key.
"""

from __future__ import annotations

import json
import os
import pathlib
import shutil
import subprocess
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
WINDOWS = ROOT / 'scripts' / 'setup-forWindows.ps1'
RESULT_MARK = 'WABI-RESULT-JSON:'
SYNTAX_MARK = 'WABI-SYNTAX-JSON:'


def find_pwsh() -> tuple[str | None, str | None]:
    """(path, error). error is set when WABI_TEST_PWSH is unusable."""
    named = os.environ.get('WABI_TEST_PWSH')
    if named:
        if os.path.isfile(named) and os.access(named, os.X_OK):
            return named, None
        return None, f'WABI_TEST_PWSH={named!r} is not an executable file'
    return shutil.which('pwsh'), None


PWSH, PWSH_ERROR = find_pwsh()
HAVE_PWSH = PWSH is not None or PWSH_ERROR is not None


RUNNER = r'''param(
  [string]$ScriptPath,
  [string]$Root,
  [string]$PublicIp = "",
  [string]$EnableTurn = "true",
  [string]$Giphy = "",
  [string]$Location = ""
)
Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"
# PowerShell's location can differ from the process's working directory, which
# is what [System.IO.File] resolves a relative path against.
if ($Location) { Set-Location -LiteralPath $Location }

$tokens = $null
$errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($ScriptPath, [ref]$tokens, [ref]$errors)
if (@($errors).Count -gt 0) { throw "The script does not parse: $(@($errors)[0].Message)" }
foreach ($function in $ast.FindAll({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] }, $false)) {
  . ([scriptblock]::Create($function.Extent.Text))
}

$result = Write-WabiEnvFiles -Root $Root -ResolvedDomain '' -ResolvedPublicIp $PublicIp `
  -EnableTurn ($EnableTurn -eq "true") -ResolvedGiphyApiKey $Giphy
$nextSteps = @(Get-WabiNextSteps -Result $result -ComposeDisplay "docker compose")
$out = [ordered]@{
  Result = $result
  NextSteps = @($nextSteps | ForEach-Object { [ordered]@{ Text = $_.Text; Color = $_.Color } })
}
Write-Output ("WABI-RESULT-JSON:" + ($out | ConvertTo-Json -Depth 5 -Compress))
'''

SYNTAX_RUNNER = r'''param([string]$ScriptPath)
Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"
$tokens = $null
$errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($ScriptPath, [ref]$tokens, [ref]$errors)
$found = [System.Collections.Generic.List[string]]::new()
foreach ($node in $ast.FindAll({ $true }, $true)) {
  $kind = $node.GetType().Name
  $line = $node.Extent.StartLineNumber
  if ($kind -in @('TernaryExpressionAst', 'PipelineChainAst')) { $found.Add("${kind} at line $line") }
  if ($node -is [System.Management.Automation.Language.BinaryExpressionAst] -and "$($node.Operator)" -eq 'QuestionQuestion') { $found.Add("?? at line $line") }
  if ($node -is [System.Management.Automation.Language.AssignmentStatementAst] -and "$($node.Operator)" -eq 'QuestionQuestionEquals') { $found.Add("??= at line $line") }
  if ($node -is [System.Management.Automation.Language.MemberExpressionAst] -and $node.NullConditional) { $found.Add("?. or ?[] at line $line ($kind)") }
}
$out = [ordered]@{ Errors = @(@($errors) | ForEach-Object { $_.Message }); Found = @($found) }
Write-Output ("WABI-SYNTAX-JSON:" + ($out | ConvertTo-Json -Depth 3 -Compress))
'''


def run_pwsh(script: pathlib.Path, *args: str, cwd: pathlib.Path | None = None) -> subprocess.CompletedProcess:
    env = dict(os.environ, POWERSHELL_TELEMETRY_OPTOUT='1', POWERSHELL_UPDATECHECK='Off')
    return subprocess.run([PWSH, '-NoProfile', '-NonInteractive', '-File', str(script), *args],
                          capture_output=True, text=True, timeout=120, env=env, cwd=cwd)


def marked_json(stdout: str, mark: str):
    for line in stdout.splitlines():
        if line.startswith(mark):
            return json.loads(line[len(mark):])
    return None


def run_env_files(env_text: str | None, public_ip: str, enable_turn: bool, giphy: str = '',
                  extra_files: dict | None = None, script: pathlib.Path | None = None,
                  relative_root: bool = False) -> dict:
    """Run Write-WabiEnvFiles in a fresh temporary root and return what it did.

    env_text None means no .env exists beforehand. relative_root passes Root as
    'root', relative to PowerShell's location, while the process runs elsewhere.
    """
    with tempfile.TemporaryDirectory(prefix='wabi-win-setup-') as tmp:
        tmp_path = pathlib.Path(tmp)
        root = tmp_path / 'root'
        (root / 'frontend').mkdir(parents=True)
        if env_text is not None:
            (root / '.env').write_bytes(env_text.encode('utf-8'))
        for name, content in (extra_files or {}).items():
            path = root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(content if isinstance(content, bytes) else content.encode('utf-8'))
        runner = tmp_path / 'runner.ps1'
        runner.write_text(RUNNER)
        args = ['-ScriptPath', str(script or WINDOWS), '-Root', 'root' if relative_root else str(root),
                '-EnableTurn', 'true' if enable_turn else 'false']
        if public_ip:
            args += ['-PublicIp', public_ip]
        if giphy:
            args += ['-Giphy', giphy]
        cwd = None
        if relative_root:
            cwd = tmp_path / 'elsewhere'
            cwd.mkdir()
            args += ['-Location', str(tmp_path)]
        done = run_pwsh(runner, *args, cwd=cwd)

        def read(name: str) -> bytes | None:
            path = root / name
            return path.read_bytes() if path.is_file() else None

        files = sorted(
            p.relative_to(root).as_posix() + ('/' if p.is_dir() else '')
            for p in root.rglob('*'))
        return {
            'code': done.returncode,
            'json': marked_json(done.stdout, RESULT_MARK),
            'stdout': done.stdout,
            'stderr': done.stderr,
            'env': read('.env'),
            'frontend_env': read('frontend/.env'),
            'caddyfile': read('Caddyfile'),
            'files': files,
        }


def env_lines(raw: bytes | None) -> dict[str, list[str]]:
    lines: dict[str, list[str]] = {}
    if raw is None:
        return lines
    for line in raw.decode('utf-8-sig').splitlines():
        if '=' in line and not line.startswith('#'):
            name, value = line.split('=', 1)
            lines.setdefault(name, []).append(value)
    return lines


@unittest.skipUnless(HAVE_PWSH, 'pwsh not installed')
class WindowsSetupBehaviourTest(unittest.TestCase):
    PUBLIC = '203.0.113.5'

    def setUp(self):
        if PWSH_ERROR:
            self.fail(PWSH_ERROR)

    def run_ok(self, *args, **kwargs) -> dict:
        out = run_env_files(*args, **kwargs)
        # stderr carries PowerShell's error, never the .env text.
        self.assertEqual(out['code'], 0, f'the script failed: {out["stderr"][-2000:]}')
        self.assertIsNotNone(out['json'], 'the runner printed no result')
        self.assertIsNotNone(out['env'], '.env was not written')
        return out

    def assert_line(self, out: dict, name: str, expected: str | None):
        """expected None: the line must be absent. Only for non-secret names."""
        values = env_lines(out['env']).get(name, [])
        if expected is None:
            self.assertEqual(values, [], f'.env has a {name} line and should not')
        else:
            self.assertEqual(values, [expected], f'.env line {name} is not {expected!r}')

    def test_fresh_run_at_a_public_address_switches_the_relay_on(self):
        out = self.run_ok(None, self.PUBLIC, True)
        self.assert_line(out, 'WABI_TURN_ENABLED', 'true')
        self.assert_line(out, 'WABI_TURN_URI', f'turn:{self.PUBLIC}:3478')
        self.assert_line(out, 'SETUP_WINDOWS_CALL_RELAY_SWITCH', 'true')
        self.assert_line(out, 'SETUP_WINDOWS_CALL_RELAY_URI', f'turn:{self.PUBLIC}:3478')
        self.assert_line(out, 'WABI_TURN_SECRET', None)
        self.assertTrue(out['json']['Result']['RelayOn'])
        self.assertIsNotNone(out['frontend_env'])
        self.assertIsNotNone(out['caddyfile'])
        self.assertEqual(out['files'], ['.env', 'Caddyfile', 'data/', 'frontend/', 'frontend/.env',
                                        'plugins/', 'uploads/'])

    def test_rerun_without_the_relay_switches_it_off(self):
        first = self.run_ok(None, self.PUBLIC, True)
        out = self.run_ok(first['env'].decode('utf-8-sig'), self.PUBLIC, False)
        self.assert_line(out, 'WABI_TURN_ENABLED', 'false')
        self.assert_line(out, 'SETUP_WINDOWS_CALL_RELAY_SWITCH', 'false')
        self.assert_line(out, 'WABI_TURN_URI', None)
        self.assertFalse(out['json']['Result']['RelayOn'])

    def test_hand_written_off_switch_stays_at_a_public_address(self):
        out = self.run_ok('WABI_TURN_ENABLED=false\n', self.PUBLIC, True)
        self.assert_line(out, 'WABI_TURN_ENABLED', 'false')
        self.assert_line(out, 'SETUP_WINDOWS_CALL_RELAY_SWITCH', None)
        result = out['json']['Result']
        self.assertFalse(result['RelayOn'])
        self.assertEqual(result['RelayReason'], 'hand-off')
        self.assertIn('WABI_TURN_ENABLED', result['RelayKept'])

    def test_private_or_shorthand_address_keeps_the_relay_off(self):
        for address in ('192.168.1.10', '8.8.8'):
            with self.subTest(address=address):
                out = self.run_ok(None, address, True)
                self.assert_line(out, 'WABI_TURN_ENABLED', 'false')
                self.assert_line(out, 'SETUP_WINDOWS_CALL_RELAY_SWITCH', 'false')
                self.assert_line(out, 'WABI_TURN_URI', None)
                self.assertFalse(out['json']['Result']['RelayOn'])

    def test_switch_value_the_server_refuses_stops_the_script_and_leaves_env(self):
        text = 'JWT_SECRET=keep-me\nWABI_TURN_ENABLED=maybe\n'
        out = run_env_files(text, self.PUBLIC, True)
        self.assertNotEqual(out['code'], 0, 'the script did not stop')
        self.assertIsNone(out['json'], 'the script returned a result')
        self.assertTrue(out['env'] == text.encode('utf-8'), '.env changed although the script stopped')
        self.assertEqual(out['files'], ['.env', 'frontend/'])
        self.assertIn('The server refuses to start unless it is true or false', out['stderr'])

    def test_next_steps_name_the_relay_for_the_fresh_result(self):
        out = self.run_ok(None, self.PUBLIC, True)
        texts = [line['Text'] for line in out['json']['NextSteps']]
        relay = [t for t in texts if t.strip().startswith('Call relay:')]
        self.assertEqual(len(relay), 1, texts)
        self.assertTrue(relay[0].startswith(f'  Call relay: on at turn:{self.PUBLIC}:3478'), relay[0])
        self.assertIn('     docker compose --profile turn up -d --build', texts)

    def test_mutation_without_the_address_rule_is_caught(self):
        # Proves the harness runs the logic: without the address check a private
        # address would switch the relay on.
        original = '$serverRelayOn = $EnableTurn -and $relayUsable'
        text = WINDOWS.read_text()
        self.assertEqual(text.count(original), 1)
        with tempfile.TemporaryDirectory(prefix='wabi-win-mutant-') as tmp:
            mutant = pathlib.Path(tmp) / 'setup-forWindows.ps1'
            mutant.write_text(text.replace(original, '$serverRelayOn = $EnableTurn'))
            out = self.run_ok(None, '192.168.1.10', True, script=mutant)
        self.assert_line(out, 'WABI_TURN_ENABLED', 'true')

    def test_script_uses_no_syntax_windows_powershell_5_refuses(self):
        with tempfile.TemporaryDirectory(prefix='wabi-win-syntax-') as tmp:
            runner = pathlib.Path(tmp) / 'syntax.ps1'
            runner.write_text(SYNTAX_RUNNER)
            done = run_pwsh(runner, '-ScriptPath', str(WINDOWS))
        self.assertEqual(done.returncode, 0, done.stderr[-2000:])
        report = marked_json(done.stdout, SYNTAX_MARK)
        self.assertIsNotNone(report, 'the syntax runner printed nothing')
        self.assertEqual(report['Errors'], [])
        self.assertEqual(report['Found'], [])
        text = WINDOWS.read_text()
        for word in ('utf8NoBOM', '-AsHashtable', 'Join-String'):
            self.assertNotIn(word.lower(), text.lower(), f'{word} is not in Windows PowerShell 5.1')


@unittest.skipUnless(HAVE_PWSH, 'pwsh not installed')
class WindowsEnvLineFormsTest(unittest.TestCase):
    """Relay lines written the other ways Docker Compose reads a .env line.

    The script follows how Compose's dotenv parser reads these forms; that
    Compose really reads them that way is not checked here (no Docker).
    """
    PUBLIC = '203.0.113.5'

    def setUp(self):
        if PWSH_ERROR:
            self.fail(PWSH_ERROR)

    def run_ok(self, env_text: str, **kwargs) -> dict:
        out = run_env_files(env_text, self.PUBLIC, True, **kwargs)
        self.assertEqual(out['code'], 0, f'the script failed: {out["stderr"][-2000:]}')
        self.assertIsNotNone(out['json'], 'the runner printed no result')
        self.assertIsNotNone(out['env'], '.env was not written')
        return out

    @staticmethod
    def raw_lines(out: dict) -> list[str]:
        return out['env'].decode('utf-8-sig').splitlines()

    def assert_kept_off(self, out: dict, line: str, times: int = 1):
        lines = self.raw_lines(out)
        self.assertEqual(lines.count(line), times, f'{line!r} is not kept exactly as written')
        self.assertNotIn('WABI_TURN_ENABLED=true', lines)
        self.assertEqual([l for l in lines if 'WABI_TURN_ENABLED' in l and not l.startswith('#')],
                         [line] * times, 'the script wrote its own WABI_TURN_ENABLED line')
        result = out['json']['Result']
        self.assertFalse(result['RelayOn'])
        self.assertEqual(result['RelayReason'], 'hand-off')
        self.assertIn('WABI_TURN_ENABLED', result['RelayKept'])

    def test_spaced_export_and_indented_switch_lines_are_found_and_kept(self):
        for line in ('WABI_TURN_ENABLED = false', 'export WABI_TURN_ENABLED=false',
                     '  WABI_TURN_ENABLED=false'):
            with self.subTest(line=line):
                out = self.run_ok(f'{line}\n')
                self.assert_kept_off(out, line)

    def test_trailing_comment_after_a_space_is_not_part_of_the_value(self):
        line = 'WABI_TURN_ENABLED=false # off for now'
        out = self.run_ok(f'{line}\n')
        self.assert_kept_off(out, line)

    def test_switch_on_two_lines_counts_as_hand_written_and_both_stay(self):
        out = self.run_ok('WABI_TURN_ENABLED=false\nWABI_TURN_ENABLED=false\n')
        self.assert_kept_off(out, 'WABI_TURN_ENABLED=false', times=2)
        self.assertNotIn('SETUP_WINDOWS_CALL_RELAY_SWITCH', out['env'].decode('utf-8-sig'))
        texts = [line['Text'] for line in out['json']['NextSteps']]
        self.assertTrue(any('WABI_TURN_ENABLED is on 2 lines in .env; this script changed none of them' in t
                            for t in texts), texts)

    def test_tab_before_hash_is_not_a_comment_and_stops_the_script(self):
        text = 'JWT_SECRET=keep-me\nWABI_TURN_ENABLED=false\t# off\n'
        out = run_env_files(text, self.PUBLIC, True)
        self.assertNotEqual(out['code'], 0, 'the script did not stop')
        self.assertIsNone(out['json'], 'the script returned a result')
        self.assertTrue(out['env'] == text.encode('utf-8'), '.env changed although the script stopped')
        self.assertIn('The server refuses to start unless it is true or false', out['stderr'])

    def test_relative_root_from_another_working_directory_finds_the_relay_lines(self):
        out = self.run_ok('WABI_TURN_ENABLED = false\n', relative_root=True)
        self.assert_kept_off(out, 'WABI_TURN_ENABLED = false')


if __name__ == '__main__':
    unittest.main()
