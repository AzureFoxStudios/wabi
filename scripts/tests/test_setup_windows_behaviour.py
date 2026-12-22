"""Runs the .env logic of scripts/setup-forWindows.ps1 under PowerShell 7.

The text checks in test_setup_scripts_call_relay.py stay; these tests run the
script's functions against a temporary folder whenever pwsh is available.
pwsh is found from the WABI_TEST_PWSH environment variable, then on PATH. When
neither is there every test skips with 'pwsh not installed'; when
WABI_TEST_PWSH names something that is not an executable file the tests fail.

They cannot prove how Windows PowerShell 5.1 runs the script (the syntax guard
only refuses forms 5.1 is known to reject), what Docker Compose reads from the
files, or that the server or coturn starts with them. A few tests run the whole
script, with stand-ins for docker and podman and with answers on standard input.

A failure message never prints the content of .env: it holds the sign-in key.
"""

from __future__ import annotations

import json
import os
import pathlib
import re
import resource
import shutil
import signal
import subprocess
import tempfile
import time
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

# Many cases in one PowerShell process, optionally under other regional settings.
# A case either runs Write-WabiEnvFiles against a folder or calls one function.
BATCH_RUNNER = r'''param(
  [string]$ScriptPath,
  [string]$CasesPath,
  [string]$ResultPath,
  [string]$Culture = ""
)
Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"
$ast = [System.Management.Automation.Language.Parser]::ParseFile($ScriptPath, [ref]$null, [ref]$null)
foreach ($function in $ast.FindAll({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] }, $false)) {
  . ([scriptblock]::Create($function.Extent.Text))
}
# For a test only: what the script makes of the relay lines in one .env file.
function Get-TestKeyReadings {
  param([string]$Path)
  $entries = @(Read-WabiEnvLines $Path)
  $readings = [ordered]@{}
  foreach ($name in @('WABI_TURN_ENABLED', 'WABI_TURN_URI', 'WABI_TURN_SECRET', 'TURN_HMAC_KEY', 'TURN_EXTERNAL_IP')) {
    $lines = Get-WabiEnvKeyLines $entries $name
    $readings[$name] = [ordered]@{ Count = $lines.Count; Value = $lines.Value; Sure = $lines.Sure }
  }
  return $readings
}
if ($Culture) {
  [System.Threading.Thread]::CurrentThread.CurrentCulture = [System.Globalization.CultureInfo]::GetCultureInfo($Culture)
  if ([System.Globalization.CultureInfo]::CurrentCulture.Name -cne $Culture) { throw "The regional settings are not $Culture" }
}
$results = foreach ($case in @([System.IO.File]::ReadAllText($CasesPath) | ConvertFrom-Json)) {
  $arguments = @{}
  foreach ($argument in $case.Arguments.PSObject.Properties) { $arguments[$argument.Name] = $argument.Value }
  $said = [System.Collections.Generic.List[string]]::new()
  $script:returned = $null
  $steps = @()
  $failure = ""
  $stopped = $false
  try {
    & $case.Function @arguments 6>&1 | ForEach-Object {
      if ($_ -is [System.Management.Automation.InformationRecord]) { $said.Add("$_") } else { $script:returned = $_ }
    }
    if ($case.Function -ceq 'Write-WabiEnvFiles') {
      $steps = @(Get-WabiNextSteps -Result $script:returned -ComposeDisplay "docker compose" |
        ForEach-Object { [ordered]@{ Text = $_.Text; Color = $_.Color } })
    }
  } catch {
    $stopped = $true
    $failure = $_.Exception.Message
  }
  [ordered]@{ Stopped = $stopped; Error = $failure; Said = $said.ToArray(); Result = $script:returned; NextSteps = $steps }
}
[System.IO.File]::WriteAllText($ResultPath, (ConvertTo-Json -InputObject @($results) -Depth 6))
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


def run_pwsh(script: pathlib.Path, *args: str, cwd: pathlib.Path | None = None, file_limit: int = 0,
             **more_env: str) -> subprocess.CompletedProcess:
    """file_limit: no file may grow past this many bytes, as on a disk that fills up."""
    env = dict(os.environ, POWERSHELL_TELEMETRY_OPTOUT='1', POWERSHELL_UPDATECHECK='Off', **more_env)
    before = None
    if file_limit:
        env['DOTNET_EnableWriteXorExecute'] = '0'   # .NET itself needs a large memory file otherwise.

        def before():
            signal.signal(signal.SIGXFSZ, signal.SIG_IGN)
            resource.setrlimit(resource.RLIMIT_FSIZE, (file_limit, file_limit))
    return subprocess.run([PWSH, '-NoProfile', '-NonInteractive', '-File', str(script), *args],
                          capture_output=True, text=True, timeout=120, env=env, cwd=cwd, preexec_fn=before)


def one_line(text: str) -> str:
    """PowerShell's error text without its colours and its bars, on one line.

    PowerShell wraps an error to the width of the window, and that width differs
    between machines, so a sentence can be cut anywhere.
    """
    return ' '.join(re.sub(r'\x1b\[[0-9;]*m|\|', ' ', text).split())


def marked_json(stdout: str, mark: str):
    for line in stdout.splitlines():
        if line.startswith(mark):
            return json.loads(line[len(mark):])
    return None


def run_in_root(tmp_path: pathlib.Path, root: pathlib.Path, public_ip: str, enable_turn: bool,
                giphy: str = '', script: pathlib.Path | None = None, relative_root: bool = False,
                file_limit: int = 0) -> dict:
    """Run Write-WabiEnvFiles once against root, which may already hold files.

    relative_root passes Root as the path of root relative to tmp_path, set as
    PowerShell's location, while the process runs in another directory.
    """
    runner = tmp_path / 'runner.ps1'
    runner.write_text(RUNNER)
    root_arg = root.relative_to(tmp_path).as_posix() if relative_root else str(root)
    args = ['-ScriptPath', str(script or WINDOWS), '-Root', root_arg,
            '-EnableTurn', 'true' if enable_turn else 'false']
    if public_ip:
        args += ['-PublicIp', public_ip]
    if giphy:
        args += ['-Giphy', giphy]
    cwd = None
    if relative_root:
        cwd = tmp_path / 'elsewhere'
        cwd.mkdir(exist_ok=True)
        args += ['-Location', str(tmp_path)]
    done = run_pwsh(runner, *args, cwd=cwd, file_limit=file_limit)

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


def make_root(tmp_path: pathlib.Path, env_text: str | bytes | None, extra_files: dict | None = None) -> pathlib.Path:
    root = tmp_path / 'root'
    (root / 'frontend').mkdir(parents=True)
    if env_text is not None:
        (root / '.env').write_bytes(env_text if isinstance(env_text, bytes) else env_text.encode('utf-8'))
    for name, content in (extra_files or {}).items():
        path = root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content if isinstance(content, bytes) else content.encode('utf-8'))
    return root


def run_env_files(env_text: str | None, public_ip: str, enable_turn: bool, giphy: str = '',
                  extra_files: dict | None = None, script: pathlib.Path | None = None,
                  relative_root: bool = False) -> dict:
    """Run Write-WabiEnvFiles in a fresh temporary root and return what it did.

    env_text None means no .env exists beforehand. relative_root passes Root as
    'root', relative to PowerShell's location, while the process runs elsewhere.
    """
    with tempfile.TemporaryDirectory(prefix='wabi-win-setup-') as tmp:
        tmp_path = pathlib.Path(tmp)
        root = make_root(tmp_path, env_text, extra_files)
        return run_in_root(tmp_path, root, public_ip, enable_turn, giphy=giphy, script=script,
                           relative_root=relative_root)


def run_functions(tmp_path: pathlib.Path, calls: list[tuple[str, dict]], culture: str = '',
                  script: pathlib.Path | None = None) -> list[dict]:
    """Call functions of the script in one PowerShell process, in order.

    Each answer holds stopped, error, said (the lines printed), result and
    next_steps. culture names the regional settings to run under.
    """
    runner = tmp_path / 'batch.ps1'
    runner.write_text(BATCH_RUNNER)
    cases = tmp_path / 'cases.json'
    cases.write_text(json.dumps([{'Function': name, 'Arguments': arguments} for name, arguments in calls]))
    results = tmp_path / 'results.json'
    done = run_pwsh(runner, '-ScriptPath', str(script or WINDOWS), '-CasesPath', str(cases),
                    '-ResultPath', str(results), *(['-Culture', culture] if culture else []))
    if done.returncode != 0:
        raise AssertionError(f'the batch runner failed: {done.stderr[-2000:]}')
    answers = json.loads(results.read_text(encoding='utf-8'))
    if len(answers) != len(calls):
        raise AssertionError(f'{len(calls)} calls gave {len(answers)} answers')
    return [{'stopped': a['Stopped'], 'error': a['Error'], 'said': a['Said'], 'result': a['Result'],
             'next_steps': a['NextSteps']} for a in answers]


def run_whole_script(root: pathlib.Path, *args: str, answers: str | None = None,
                     program: str = 'docker') -> subprocess.CompletedProcess:
    """Run the script itself against root, as an operator does.

    answers holds the lines typed at the questions; None runs it with
    -NonInteractive. A stand-in answers 'docker compose version', and the look-up
    of the public address fails.
    """
    tools = root.parent / 'bin'
    tools.mkdir(exist_ok=True)
    (tools / program).write_text('#!/bin/sh\nexit 0\n')
    (tools / program).chmod(0o755)
    (root / 'docker-compose.yml').write_text('services: {}\n')
    # A closed port: the look-up must not leave this machine.
    closed = 'http://127.0.0.1:9'
    env = dict(os.environ, POWERSHELL_TELEMETRY_OPTOUT='1', POWERSHELL_UPDATECHECK='Off', PATH=str(tools),
               HTTPS_PROXY=closed, https_proxy=closed, NO_PROXY='', no_proxy='')
    options = ['-NonInteractive'] if answers is None else []
    return subprocess.run([PWSH, '-NoProfile', *options, '-File', str(WINDOWS), '-OutputRoot', str(root),
                           *options, *args],
                          input=answers, capture_output=True, text=True, timeout=120, env=env)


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
        self.assertIn('The server refuses to start unless it is true or false', one_line(out['stderr']))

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
        # The last value is what this script wrote for itself, so only the number
        # of lines says that the operator was here.
        mark = 'SETUP_WINDOWS_CALL_RELAY_SWITCH=false'
        out = self.run_ok(f'WABI_TURN_ENABLED=false\nWABI_TURN_ENABLED=false\n{mark}\n')
        self.assert_kept_off(out, 'WABI_TURN_ENABLED=false', times=2)
        self.assertEqual(self.raw_lines(out).count(mark), 1)
        texts = [line['Text'] for line in out['json']['NextSteps']]
        self.assertTrue(any('WABI_TURN_ENABLED is on 2 lines in .env; this script changed none of them' in t
                            for t in texts), texts)

    def test_tab_before_hash_is_not_a_comment_and_stops_the_script(self):
        text = 'JWT_SECRET=keep-me\nWABI_TURN_ENABLED=false\t# off\n'
        out = run_env_files(text, self.PUBLIC, True)
        self.assertNotEqual(out['code'], 0, 'the script did not stop')
        self.assertIsNone(out['json'], 'the script returned a result')
        self.assertTrue(out['env'] == text.encode('utf-8'), '.env changed although the script stopped')
        self.assertIn('The server refuses to start unless it is true or false', one_line(out['stderr']))

    def test_relative_root_from_another_working_directory_finds_the_relay_lines(self):
        out = self.run_ok('WABI_TURN_ENABLED = false\n', relative_root=True)
        self.assert_kept_off(out, 'WABI_TURN_ENABLED = false')


# The keys of the .env and frontend/.env here-strings as they were before this
# script kept other lines (build round 8c7, base 794256e).
TODAY_ENV_KEYS = [
    'FRONTEND_URL', 'PUBLIC_URL', 'ALLOWED_ORIGINS', 'NODE_ENV', 'PORT', 'WABI_MODE', 'WABI_RUNTIME',
    'STATE_OUTBOX_PATH', 'STATE_OUTBOX_REDACT_SENSITIVE', 'STATE_OUTBOX_MAX_BYTES',
    'STATE_OUTBOX_TRUNCATE_MIN_BYTES', 'STATE_PLANE_SCHEMA_VERSION', 'STATE_PLANE_SCHEMA_AUTO_APPLY',
    'STATE_REDUCER_INGRESS_ENABLED', 'STATE_REDUCER_INGRESS_REQUIRE_SIGNATURE',
    'STATE_REDUCER_INGRESS_MAX_SKEW_MS', 'STATE_REDUCER_INGRESS_MAX_BODY_BYTES', 'WEBHOOK_MAX_BODY_BYTES',
    'WEBHOOK_ALLOW_PRIVATE_TARGETS', 'WEBHOOK_ALLOWED_HOSTS', 'WEBHOOK_MAX_DNS_RECORDS',
    'WEBHOOK_MAX_CONCURRENT_DELIVERIES', 'WEBHOOK_MAX_EVENT_FANOUT', 'JWT_SECRET', 'DATA_DIR',
    'PLUGINS_DIR', 'PLUGINS_ENABLED', 'PLUGINS_ALLOW_INSTALL',
    'WABI_VIDEO_COMPRESSION_CLIENT_METRICS_ENABLED', 'STATIC_DIR', 'TURN_EXTERNAL_IP', 'TURN_REALM',
    'TURN_HMAC_KEY', 'MEDIA_LOCAL_ENHANCED_ENABLED', 'MEDIA_SRT_GATEWAY_ENABLED', 'MEDIA_SRT_GATEWAY_URL',
    'MEDIA_GATEWAY_HEARTBEAT_TIMEOUT_MS', 'MEDIA_GATEWAY_KEY', 'MEDIA_SRT_SESSION_TTL_SECONDS',
    'MEDIA_SRT_BASE_PORT', 'MEDIA_GATEWAY_ORIGIN_URL', 'MEDIA_GATEWAY_REGION',
    'MEDIA_GATEWAY_HEARTBEAT_INTERVAL_MS', 'MEDIA_GATEWAY_SESSION_SYNC_INTERVAL_MS', 'SFU_PROVIDER',
    'LIVEKIT_URL', 'LIVEKIT_API_KEY', 'LIVEKIT_API_SECRET', 'CLOUDFLARE_TUNNEL_TOKEN', 'TUNNEL_CONNECTOR',
    'OPENMOJI_VERSION', 'ENABLE_TURN_PROFILE', 'VITE_TURN_SERVER', 'VITE_TURN_PORT', 'VITE_USE_TURNS',
    'VITE_ENABLE_GOOGLE_STUN', 'VITE_SOCKET_URL', 'VITE_GIPHY_API_KEY',
]
TODAY_FRONTEND_ENV_KEYS = [
    'VITE_SOCKET_URL', 'VITE_GIPHY_API_KEY', 'VITE_TURN_SERVER', 'VITE_TURN_PORT', 'VITE_USE_TURNS',
    'VITE_ENABLE_GOOGLE_STUN', 'VITE_VIDEO_COMPRESSION_CLIENT_METRICS',
]

FAKE_ROOT_KEY = '0' * 64
FAKE_WABI_JWT_KEY = 'test-only-wabi-jwt-key-' + 'z' * 30


@unittest.skipUnless(HAVE_PWSH, 'pwsh not installed')
class WindowsRerunKeepsLinesTest(unittest.TestCase):
    """A rerun keeps every .env line the script does not own (F3).

    Fake values only. What these cannot prove: how Windows PowerShell 5.1 runs
    it, Windows file permissions on the copies, or that Compose reads CRLF
    line ends the same way.
    """
    PUBLIC = '198.51.100.4'
    UNOWNED = [
        '# my note',
        f'WABIDB_ROOT_KEY={FAKE_ROOT_KEY}',
        f'WABI_JWT_KEY={FAKE_WABI_JWT_KEY}',
        'CLOUDFLARE_TUNNEL_TOKEN=test-token',
        'PLUGINS_ENABLED=true',
        'FOO=bar',
    ]
    SECRETS = [FAKE_ROOT_KEY, FAKE_WABI_JWT_KEY, 'test-token']

    def setUp(self):
        if PWSH_ERROR:
            self.fail(PWSH_ERROR)
        self._tmp = tempfile.TemporaryDirectory(prefix='wabi-win-rerun-')
        self.tmp = pathlib.Path(self._tmp.name)

    def tearDown(self):
        self._tmp.cleanup()

    def run_ok(self, root: pathlib.Path, public_ip: str, enable_turn: bool = True, **kwargs) -> dict:
        out = run_in_root(self.tmp, root, public_ip, enable_turn, **kwargs)
        self.assertEqual(out['code'], 0, f'the script failed: {out["stderr"][-2000:]}')
        self.assertIsNotNone(out['json'], 'the runner printed no result')
        self.assertIsNotNone(out['env'], '.env was not written')
        return out

    @staticmethod
    def copies(root: pathlib.Path, name: str) -> list[pathlib.Path]:
        return sorted(root.glob(name + '.bak-*'))

    @staticmethod
    def lines(raw: bytes) -> list[str]:
        return raw.decode('utf-8-sig').splitlines()

    def assert_no_secret(self, text: str, secrets: list[str]):
        # Also without spaces: a wrapped error can cut a value in two.
        joined = one_line(text).replace(' ', '')
        for secret in secrets:
            if secret:
                self.assertFalse(secret in text, 'the output holds a secret value')
                self.assertFalse(one_line(secret).replace(' ', '') in joined, 'the output holds a secret value')

    def test_rerun_keeps_unowned_lines_and_saves_one_copy(self):
        old = '\n'.join(self.UNOWNED + ['FRONTEND_URL=http://localhost:3001']) + '\n'
        root = make_root(self.tmp, old)
        out = self.run_ok(root, self.PUBLIC)
        lines = self.lines(out['env'])
        for line in self.UNOWNED:
            self.assertEqual(lines.count(line), 1, f'{line.split("=")[0]!r} line is not kept as written')
        kept = [l for l in lines if l in self.UNOWNED]
        self.assertEqual(kept, self.UNOWNED, 'kept lines changed order')
        self.assertTrue(lines[:len(self.UNOWNED)] == self.UNOWNED, 'kept lines moved')
        self.assertEqual(env_lines(out['env'])['FRONTEND_URL'], ['http://localhost:3001'])
        self.assertEqual(env_lines(out['env'])['TURN_EXTERNAL_IP'], [self.PUBLIC])
        copies = self.copies(root, '.env')
        self.assertEqual(len(copies), 1, [c.name for c in copies])
        self.assertTrue(copies[0].read_bytes() == old.encode(), 'the copy is not the old .env')
        self.assertRegex(copies[0].name, r'^\.env\.bak-\d{8}T\d{6}Z(-\d+)?$')
        stdout = out['stdout']
        self.assertIn(f'Saved a copy of the old .env as {copies[0].name} (it holds your secrets; '
                      'delete it when you no longer need it).', stdout)
        self.assertIn('Changed in .env:', stdout)
        self.assertIn('TURN_EXTERNAL_IP', stdout)
        values = env_lines(out['env'])
        # WABI_JWT_KEY is the sign-in key here, so no JWT_SECRET is written.
        self.assertFalse('JWT_SECRET' in values, 'a JWT_SECRET line was written next to WABI_JWT_KEY')
        self.assert_no_secret(stdout + out['stderr'], self.SECRETS + values['TURN_HMAC_KEY'])

        # Same answers again: the keys are kept, so nothing differs, nothing is
        # written and no second copy is made.
        again = self.run_ok(root, self.PUBLIC)
        self.assertEqual(len(self.copies(root, '.env')), 1)
        self.assertTrue(again['env'] == out['env'], 'the rerun changed .env')
        self.assertIn('.env (unchanged)', again['stdout'])
        self.assert_no_secret(again['stdout'] + again['stderr'], self.SECRETS + values['TURN_HMAC_KEY'])
        # The Caddyfile did not change, so it has no copy.
        self.assertEqual(self.copies(root, 'Caddyfile'), [])

    def test_sign_in_key_kept_only_in_env_survives_a_rerun(self):
        # The server refuses to start over existing data without its key.
        line = f'WABI_JWT_KEY={FAKE_WABI_JWT_KEY}'
        root = make_root(self.tmp, line + '\n', {'data/wabi-server/wabidb/0000.seg': b'\x00'})
        out = self.run_ok(root, self.PUBLIC)
        self.assertEqual(self.lines(out['env']).count(line), 1, 'WABI_JWT_KEY is gone')

    def test_relay_off_rerun_removes_the_scripts_own_relay_lines(self):
        root = make_root(self.tmp, None)
        first = self.run_ok(root, '203.0.113.5')
        self.assertEqual(env_lines(first['env'])['WABI_TURN_URI'], ['turn:203.0.113.5:3478'])
        out = self.run_ok(root, '203.0.113.5', enable_turn=False)
        values = env_lines(out['env'])
        self.assertFalse('WABI_TURN_URI' in values, 'WABI_TURN_URI is still there')
        self.assertFalse('SETUP_WINDOWS_CALL_RELAY_URI' in values, 'SETUP_WINDOWS_CALL_RELAY_URI is still there')
        self.assertEqual(values['WABI_TURN_ENABLED'], ['false'])

    def test_empty_giphy_answer_keeps_the_frontend_key(self):
        root = make_root(self.tmp, None, {'frontend/.env': 'VITE_GIPHY_API_KEY=test-giphy\n'})
        out = self.run_ok(root, self.PUBLIC)
        self.assertEqual(env_lines(out['frontend_env'])['VITE_GIPHY_API_KEY'], ['test-giphy'])
        self.assertEqual(len(self.copies(root, 'frontend/.env')), 1)
        self.assertNotIn('test-giphy', out['stdout'])
        given = self.run_ok(root, self.PUBLIC, giphy='test-giphy-2')
        self.assertEqual(env_lines(given['frontend_env'])['VITE_GIPHY_API_KEY'], ['test-giphy-2'])

    def test_google_stun_stays_as_it_is_and_is_said_when_on(self):
        notice = 'Google STUN is on in frontend/.env.'
        root = make_root(self.tmp, None, {'frontend/.env': 'VITE_ENABLE_GOOGLE_STUN=true\n'})
        out = self.run_ok(root, self.PUBLIC)
        self.assertEqual(env_lines(out['frontend_env'])['VITE_ENABLE_GOOGLE_STUN'], ['true'])
        self.assertIn(notice, json.dumps(out['json']))
        shutil.rmtree(root)
        fresh = self.run_ok(make_root(self.tmp, None), self.PUBLIC)
        self.assertEqual(env_lines(fresh['frontend_env'])['VITE_ENABLE_GOOGLE_STUN'], ['false'])
        self.assertEqual(env_lines(fresh['env'])['VITE_ENABLE_GOOGLE_STUN'], ['false'])
        self.assertNotIn(notice, json.dumps(fresh['json']))

    def test_a_replaced_giphy_key_is_named_but_not_shown(self):
        root = make_root(self.tmp, None, {'frontend/.env': 'VITE_GIPHY_API_KEY=test-giphy-old\n'})
        out = self.run_ok(root, self.PUBLIC, giphy='test-giphy-new')
        self.assertEqual(env_lines(out['frontend_env'])['VITE_GIPHY_API_KEY'], ['test-giphy-new'])
        self.assertIn('    VITE_GIPHY_API_KEY\n', out['stdout'])
        self.assert_no_secret(out['stdout'] + out['stderr'], ['test-giphy-old', 'test-giphy-new'])

    def test_every_changed_file_gets_one_copy_of_its_old_text(self):
        old = {'.env': 'FOO=bar\n', 'frontend/.env': 'VITE_TURN_SERVER=192.0.2.1\n',
               'Caddyfile': 'old.example {\n    reverse_proxy localhost:1\n}\n'}
        root = make_root(self.tmp, None, old)
        out = self.run_ok(root, self.PUBLIC)
        for name, text in old.items():
            with self.subTest(file=name):
                self.assertFalse((root / name).read_text() == text, f'{name} did not change')
                copies = self.copies(root, name)
                self.assertEqual(len(copies), 1)
                self.assertTrue(copies[0].read_text() == text, 'the copy does not hold the old text')
                self.assertIn(f'  Saved a copy of the old {name} as {name}{copies[0].name[len(root.joinpath(name).name):]}',
                              out['stdout'])

    def test_a_copy_never_replaces_an_older_file(self):
        # A copy is named after the second it is made in, so every name it could
        # get in the next minute is taken.
        root = make_root(self.tmp, 'FOO=bar\n')
        now = int(time.time())
        taken = [root / time.strftime('.env.bak-%Y%m%dT%H%M%SZ', time.gmtime(now + second)) for second in range(-1, 100)]
        for path in taken:
            path.write_text('an older copy\n')
        self.run_ok(root, self.PUBLIC)
        self.assertEqual({path.read_text() for path in taken}, {'an older copy\n'})
        new = set(self.copies(root, '.env')) - set(taken)
        self.assertEqual([re.sub(r'\d{8}T\d{6}', 'TIME', path.name) for path in new], ['.env.bak-TIMEZ-2'])
        self.assertEqual({path.read_text() for path in new}, {'FOO=bar\n'})

    def test_first_run_writes_every_key_of_the_old_template(self):
        root = make_root(self.tmp, None)
        out = self.run_ok(root, self.PUBLIC)
        values = env_lines(out['env'])
        self.assertEqual([k for k in TODAY_ENV_KEYS if values.get(k, []) == []], [])
        self.assertEqual([k for k in TODAY_ENV_KEYS if len(values[k]) != 1], [])
        front = env_lines(out['frontend_env'])
        self.assertEqual([k for k in TODAY_FRONTEND_ENV_KEYS if len(front.get(k, [])) != 1], [])
        # In the old order.
        names = [l.split('=', 1)[0] for l in self.lines(out['env']) if '=' in l and not l.startswith('#')]
        self.assertEqual([n for n in names if n in TODAY_ENV_KEYS], TODAY_ENV_KEYS)
        self.assertTrue(out['env'].endswith(os.linesep.encode()))
        self.assertEqual([p for p in out['files'] if '.bak-' in p], [])

    def test_line_breaks_and_unowned_lines_stay_byte_for_byte(self):
        for newline, final in (('\r\n', False), ('\n', True)):
            with self.subTest(newline=repr(newline), final=final):
                with tempfile.TemporaryDirectory(prefix='wabi-win-nl-') as tmp:
                    tmp_path = pathlib.Path(tmp)
                    text = newline.join(self.UNOWNED + ['TURN_EXTERNAL_IP=192.0.2.9']) + (newline if final else '')
                    root = make_root(tmp_path, text.encode())
                    out = run_in_root(tmp_path, root, self.PUBLIC, True)
                    self.assertEqual(out['code'], 0, out['stderr'][-2000:])
                    raw = out['env']
                    for line in self.UNOWNED:
                        self.assertTrue((line + newline).encode() in raw, f'{line.split("=")[0]!r} changed')
                    self.assertTrue(raw.startswith(newline.join(self.UNOWNED).encode()))
                    if newline == '\r\n':
                        self.assertFalse(b'\n' in raw.replace(b'\r\n', b''), 'a bare LF was written')
                        self.assertFalse(raw.endswith(b'\n'), 'a final line break was added')
                    else:
                        self.assertFalse(b'\r' in raw, 'a CR was written')
                        self.assertTrue(raw.endswith(b'\n'))
                    self.assertFalse(raw.startswith(b'\xef\xbb\xbf'), 'a byte-order mark was written')
                    self.assertEqual(env_lines(raw)['TURN_EXTERNAL_IP'], [self.PUBLIC])

    def test_answer_on_two_lines_is_left_alone_and_named(self):
        text = 'TURN_REALM=one.example\nTURN_REALM=two.example\n'
        root = make_root(self.tmp, text)
        out = self.run_ok(root, self.PUBLIC)
        self.assertEqual(env_lines(out['env'])['TURN_REALM'], ['one.example', 'two.example'])
        self.assertIn('TURN_REALM is on 2 lines in .env; this script changed none of them.', out['stdout'])

    def test_relative_root_from_another_directory_writes_the_right_env(self):
        root = make_root(self.tmp, 'FOO=bar\n')
        out = self.run_ok(root, self.PUBLIC, relative_root=True)
        self.assertTrue('FOO=bar' in self.lines(out['env']), 'FOO=bar is gone')
        self.assertEqual(env_lines(out['env'])['TURN_EXTERNAL_IP'], [self.PUBLIC])
        self.assertEqual(len(self.copies(root, '.env')), 1)
        self.assertFalse((self.tmp / 'elsewhere' / '.env').exists())


FAKE_JWT_SECRET = 'test-only-sign-in-key-' + 'x' * 30
FAKE_RELAY_KEY = 'test-only-relay-key-' + 'y' * 30
FAKE_SERVER_KEY = 'test-only-server-own-key-' + 'k' * 30
# What the server counts as existing data, and its own key file.
SEGMENT = {'data/wabi-server/wabidb/0000.seg': b'\x00'}
OWN_KEY = {'data/wabi-server/jwt_secret': FAKE_SERVER_KEY}
NEW_SIGN_IN_KEY = 'Made a new sign-in key (JWT_SECRET).'
NEW_RELAY_KEY = 'Made a new TURN_HMAC_KEY, the key coturn and the server share'


@unittest.skipUnless(HAVE_PWSH, 'pwsh not installed')
class WindowsRerunKeysTest(unittest.TestCase):
    """A rerun keeps a usable JWT_SECRET and TURN_HMAC_KEY (F3).

    A key is made new only when it is missing, a public example or one the
    server or the bundled relay refuses, and the script stops before writing
    only when the server itself would refuse to start for want of a sign-in
    key. A key line Compose may read differently from this script is never
    judged. Fake values only.

    What these cannot prove: that a real server keeps its sign-ins after
    'up -d', a real call through coturn, how Windows PowerShell 5.1 runs it,
    how Windows reports a folder it may not read, or that Compose reads $NAME,
    quotes and backslashes the way the script assumes (no Docker here).
    """
    PUBLIC = '203.0.113.5'

    def setUp(self):
        if PWSH_ERROR:
            self.fail(PWSH_ERROR)

    def run_case(self, env_text: str | None, extra_files: dict | None = None, enable_turn: bool = True,
                 prepare=None, runs: int = 1) -> dict:
        """Run the script in a fresh root; runs=2 runs it twice and returns the second run."""
        with tempfile.TemporaryDirectory(prefix='wabi-win-keys-') as tmp:
            tmp_path = pathlib.Path(tmp)
            root = make_root(tmp_path, env_text, extra_files)
            if prepare:
                prepare(root)
            out = None
            for _ in range(runs):
                first = out
                out = run_in_root(tmp_path, root, self.PUBLIC, enable_turn)
                out['first'] = first
                out['copies'] = sorted(p.name for p in root.glob('.env.bak-*'))
            return out

    def ok(self, out: dict) -> dict:
        self.assertEqual(out['code'], 0, f'the script failed: {out["stderr"][-2000:]}')
        self.assertIsNotNone(out['json'], 'the runner printed no result')
        self.assertIsNotNone(out['env'], '.env was not written')
        return out

    def stopped(self, out: dict, old_text: str | None, before: list[str]):
        """The script stopped and left the folder as it was (before: its files)."""
        self.assertNotEqual(out['code'], 0, 'the script did not stop')
        self.assertIsNone(out['json'], 'the script returned a result')
        if old_text is None:
            self.assertIsNone(out['env'], '.env was written although the script stopped')
        else:
            self.assertTrue(out['env'] == old_text.encode('utf-8'), '.env changed although the script stopped')
        self.assertEqual(out['files'], before, 'the script wrote or made something before it stopped')

    @staticmethod
    def raw_lines(out: dict) -> list[str]:
        return out['env'].decode('utf-8-sig').splitlines()

    def assert_kept(self, out: dict, text: str, message: str = 'a line that should be kept changed'):
        """The first lines of .env are still exactly the old ones. Never prints them."""
        old = text.splitlines()
        self.assertTrue(self.raw_lines(out)[:len(old)] == old, message)

    def assert_value(self, out: dict, name: str, expected: str):
        self.assertTrue(env_lines(out['env']).get(name, []) == [expected], f'{name} is not the expected value')

    def one_value(self, out: dict, name: str) -> str:
        values = env_lines(out['env']).get(name, [])
        self.assertEqual(len(values), 1, f'.env has {len(values)} {name} lines')
        return values[0]

    def assert_new_key(self, value: str, old: str):
        """value is a key this script made: random, long enough, not the old one."""
        self.assertFalse(value == old, 'the old value is still there')
        self.assertGreaterEqual(len(value), 32)
        self.assertRegex(value, r'^[A-Za-z0-9+/=]+$')

    def assert_not_shown(self, out: dict, *values: str):
        text = out['stdout'] + out['stderr']
        joined = one_line(text).replace(' ', '')
        for value in values:
            self.assertFalse(value in text or value in joined, 'the output holds a key or part of one')

    def sign_in_key_lines(self, out: dict) -> list[str]:
        return [line for line in out['stdout'].splitlines()
                if 'Made a new' in line and ('sign-in key' in line or 'JWT_SECRET' in line)]

    # Kept keys

    def test_usable_keys_are_kept_and_a_second_run_makes_no_copy(self):
        text = f'JWT_SECRET={FAKE_JWT_SECRET}\nTURN_HMAC_KEY={FAKE_RELAY_KEY}\n'
        out = self.ok(self.run_case(text, runs=2))
        first = self.ok(out['first'])
        for run in (first, out):
            self.assert_kept(run, text, 'the two key lines are not kept as written')
            self.assert_value(run, 'JWT_SECRET', FAKE_JWT_SECRET)
            self.assert_value(run, 'TURN_HMAC_KEY', FAKE_RELAY_KEY)
            self.assertNotIn('Made a new', run['stdout'])
            self.assert_not_shown(run, FAKE_JWT_SECRET, FAKE_RELAY_KEY)
        # The first run adds the missing defaults and saves one copy; the second changes nothing.
        self.assertEqual(len(out['copies']), 1, out['copies'])
        self.assertTrue(out['env'] == first['env'], 'the second run changed .env')
        self.assertIn('.env (unchanged)', out['stdout'])

    def test_kept_keys_survive_with_existing_data(self):
        text = f'JWT_SECRET={FAKE_JWT_SECRET}\nTURN_HMAC_KEY={FAKE_RELAY_KEY}\n'
        out = self.ok(self.run_case(text, SEGMENT))
        self.assert_kept(out, text)
        self.assertEqual(self.sign_in_key_lines(out), [])

    def test_matching_relay_secret_keeps_the_scripts_relay_on(self):
        uri = f'turn:{self.PUBLIC}:3478'
        text = (f'JWT_SECRET={FAKE_JWT_SECRET}\nTURN_HMAC_KEY={FAKE_RELAY_KEY}\n'
                f'WABI_TURN_SECRET={FAKE_RELAY_KEY}\nWABI_TURN_ENABLED=true\nWABI_TURN_URI={uri}\n'
                f'SETUP_WINDOWS_CALL_RELAY_SWITCH=true\nSETUP_WINDOWS_CALL_RELAY_URI={uri}\n')
        out = self.ok(self.run_case(text))
        result = out['json']['Result']
        self.assertTrue(result['RelayOn'])
        self.assertNotEqual(result['RelayReason'], 'secret-differs')
        self.assertFalse(result['RelaySecretDiffers'])
        self.assert_kept(out, text, 'a key or relay line changed')
        self.assert_not_shown(out, FAKE_RELAY_KEY, FAKE_JWT_SECRET)

    def test_relay_secret_that_differs_from_the_kept_key_keeps_the_relay_off(self):
        # Also when only the letter case differs: the keys are compared exactly.
        for secret in ('test-only-another-relay-secret-' + 'w' * 20, FAKE_RELAY_KEY.upper()):
            with self.subTest(secret=secret[:14]):
                text = (f'JWT_SECRET={FAKE_JWT_SECRET}\nTURN_HMAC_KEY={FAKE_RELAY_KEY}\n'
                        f'WABI_TURN_SECRET={secret}\n')
                out = self.ok(self.run_case(text))
                result = out['json']['Result']
                self.assertFalse(result['RelayOn'])
                self.assertEqual(result['RelayReason'], 'secret-differs')
                self.assertEqual(env_lines(out['env'])['WABI_TURN_ENABLED'], ['false'])
                relay = [l['Text'] for l in out['json']['NextSteps'] if 'Call relay:' in l['Text']]
                self.assertEqual(len(relay), 1, relay)
                self.assertIn('differs from TURN_HMAC_KEY, so the bundled relay would refuse', relay[0])
                self.assert_value(out, 'TURN_HMAC_KEY', FAKE_RELAY_KEY)

    # The relay key

    def test_public_example_relay_key_is_replaced(self):
        for old in ('REPLACE_ME_openssl_rand_base64_32',    # .env.example
                    'YOUR_OPERATOR_GENERATED_SECRET',       # turn-server/README.md
                    'replace_with_long_random_shared_secret', 'Replace_Me_later'):
            with self.subTest(old=old):
                text = f'JWT_SECRET={FAKE_JWT_SECRET}\nTURN_HMAC_KEY={old}\n'
                out = self.ok(self.run_case(text))
                self.assert_new_key(self.one_value(out, 'TURN_HMAC_KEY'), old)
                self.assertTrue(self.raw_lines(out)[1].startswith('TURN_HMAC_KEY='), 'the line moved')
                self.assertIn(NEW_RELAY_KEY + ' (the old value was the public example).', out['stdout'])
                self.assert_not_shown(out, old, self.one_value(out, 'TURN_HMAC_KEY'))
                self.assert_value(out, 'JWT_SECRET', FAKE_JWT_SECRET)
                self.assertEqual(len(out['copies']), 1, 'the old .env was not copied')

    def test_empty_or_bracketed_relay_key_is_replaced(self):
        for old, words in (('', NEW_RELAY_KEY + '.'),
                           ('<paste-a-key-here>', NEW_RELAY_KEY + ' (the old value was a placeholder).')):
            with self.subTest(old=old):
                out = self.ok(self.run_case(f'JWT_SECRET={FAKE_JWT_SECRET}\nTURN_HMAC_KEY={old}\n'))
                self.assert_new_key(self.one_value(out, 'TURN_HMAC_KEY'), old)
                self.assertIn(words, out['stdout'])
                if old:
                    self.assert_not_shown(out, old)

    def test_relay_key_the_bundled_relay_refuses_is_replaced(self):
        for line, old in (('TURN_HMAC_KEY="two words and more than thirty two chars"',
                           'two words and more than thirty two chars'),
                          ('TURN_HMAC_KEY=test-only-relay-key-with-a-backslash\\-' + 'y' * 20,
                           'test-only-relay-key-with-a-backslash'),
                          ('TURN_HMAC_KEY=test-only-relay-key-with-an-accent-\u00e9-' + 'y' * 20,
                           'test-only-relay-key-with-an-accent')):
            with self.subTest(old=old):
                out = self.ok(self.run_case(f'JWT_SECRET={FAKE_JWT_SECRET}\n{line}\n'))
                self.assert_new_key(self.one_value(out, 'TURN_HMAC_KEY'), old)
                self.assertIn('Made a new TURN_HMAC_KEY: the old one had a character the bundled relay refuses.',
                              out['stdout'])
                self.assert_not_shown(out, old, 'two words')

    def test_relay_key_line_compose_may_read_differently_is_not_replaced(self):
        # In double quotes Compose reads the backslash as an escape, so what this
        # script takes for a refused character may not reach the relay at all.
        line = 'TURN_HMAC_KEY="test-only-relay\\$key-' + 'y' * 20 + '"'
        out = self.ok(self.run_case(f'JWT_SECRET={FAKE_JWT_SECRET}\n{line}\n'))
        self.assert_kept(out, f'JWT_SECRET={FAKE_JWT_SECRET}\n{line}\n', 'the TURN_HMAC_KEY line changed')
        self.assertEqual(len(env_lines(out['env'])['TURN_HMAC_KEY']), 1)
        self.assertNotIn('Made a new TURN_HMAC_KEY', out['stdout'])
        warned = [l for l in out['stdout'].splitlines() if 'cannot be sure how Compose reads' in l]
        self.assertEqual(len(warned), 1, out['stdout'][-1500:])
        self.assertIn('the TURN_HMAC_KEY line in .env', warned[0])
        self.assert_not_shown(out, 'test-only-relay')

    def test_unused_old_relay_secret_name_is_pointed_out(self):
        text = f'JWT_SECRET={FAKE_JWT_SECRET}\nTURN_SHARED_SECRET=test-only-old-relay-secret\n'
        out = self.ok(self.run_case(text))
        self.assertTrue('TURN_SHARED_SECRET=test-only-old-relay-secret' in self.raw_lines(out),
                        'the TURN_SHARED_SECRET line is gone')
        self.assert_new_key(self.one_value(out, 'TURN_HMAC_KEY'), '')
        self.assertIn(NEW_RELAY_KEY + '.', out['stdout'])
        self.assertIn('TURN_SHARED_SECRET in .env is not read by anything; you may delete that line.', out['stdout'])
        self.assert_not_shown(out, 'test-only-old-relay-secret')

    def test_relay_key_on_two_lines_is_left_alone_and_named(self):
        for last, hint in ((FAKE_RELAY_KEY, None),
                           ('REPLACE_ME_openssl_rand_base64_32', 'a public example value'),
                           ('"two words"', 'has a character the bundled relay refuses')):
            with self.subTest(last=last[:10]):
                text = f'JWT_SECRET={FAKE_JWT_SECRET}\nTURN_HMAC_KEY=test-only-first-relay-key\nTURN_HMAC_KEY={last}\n'
                out = self.ok(self.run_case(text))
                self.assert_kept(out, text, 'a TURN_HMAC_KEY line changed')
                self.assertEqual(len(env_lines(out['env'])['TURN_HMAC_KEY']), 2, 'a TURN_HMAC_KEY line was added')
                named = [l for l in out['stdout'].splitlines() if 'TURN_HMAC_KEY is on 2 lines in .env' in l]
                self.assertEqual(len(named), 1, out['stdout'][-1500:])
                self.assertIn('this script changed none of them', named[0])
                if hint:
                    self.assertIn(hint, named[0])
                self.assertNotIn('Made a new TURN_HMAC_KEY', out['stdout'])
                self.assert_not_shown(out, 'test-only-first-relay-key', FAKE_RELAY_KEY, 'two words')

    def test_empty_relay_key_on_two_lines_keeps_the_scripts_relay_off(self):
        # The server refuses to start with the relay on and no relay key, and
        # this script changes neither line, so it must not switch the relay on.
        text = f'JWT_SECRET={FAKE_JWT_SECRET}\nTURN_HMAC_KEY=test-only-first-relay-key\nTURN_HMAC_KEY=\n'
        out = self.ok(self.run_case(text))
        self.assert_kept(out, text)
        result = out['json']['Result']
        self.assertFalse(result['RelayOn'])
        self.assertEqual(result['RelayReason'], 'key-empty')
        self.assertEqual(env_lines(out['env'])['WABI_TURN_ENABLED'], ['false'])
        relay = [l['Text'] for l in out['json']['NextSteps'] if 'Call relay:' in l['Text']]
        self.assertEqual(len(relay), 1, relay)
        self.assertIn('Call relay: off. TURN_HMAC_KEY', relay[0])

    # The sign-in key

    def test_short_or_development_jwt_secret_is_replaced_and_said(self):
        # The server trims the value before it counts: 30 letters inside spaces are
        # too short, also when the spaces are no-break spaces (two bytes each).
        for old in ('short', 'dev-secret-change-in-production', 'a' * 31,
                    '"  ' + 'c' * 30 + '  "', '"\u00a0' + 'c' * 30 + '\u00a0"'):
            with self.subTest(old=ascii(old[:8])):
                out = self.ok(self.run_case(f'JWT_SECRET={old}\nTURN_HMAC_KEY={FAKE_RELAY_KEY}\n', SEGMENT))
                self.assert_new_key(self.one_value(out, 'JWT_SECRET'), old)
                self.assertTrue(self.raw_lines(out)[0].startswith('JWT_SECRET='), 'the line moved')
                self.assertRegex(out['stdout'], r'JWT_SECRET in \.env was not one the server accepts \([^)]+\), '
                                                r'so the server could not start with it\. Made a new one; '
                                                r'everyone signs in again\.')
                self.assert_not_shown(out, self.one_value(out, 'JWT_SECRET'))
                if old != 'short':
                    self.assert_not_shown(out, old, 'c' * 30)
                self.assertEqual(len(out['copies']), 1, 'the old .env was not copied')
                self.assert_value(out, 'TURN_HMAC_KEY', FAKE_RELAY_KEY)

    def test_key_of_exactly_32_bytes_is_kept(self):
        # The server counts bytes after trimming: 32 are enough, in quotes too.
        for line in ('JWT_SECRET=' + 'b' * 32, 'JWT_SECRET="' + 'b' * 32 + '"',
                     'JWT_SECRET=' + '\u00e9' * 16, 'JWT_SECRET=' + 'b' * 32 + ' # mine'):
            with self.subTest(line=line[:14]):
                out = self.ok(self.run_case(line + '\n', SEGMENT))
                self.assert_kept(out, line, 'JWT_SECRET is not kept as written')
                self.assertEqual(len(env_lines(out['env'])['JWT_SECRET']), 1)
                self.assertEqual(self.sign_in_key_lines(out), [])

    def test_public_example_jwt_secret_is_replaced_and_said(self):
        old = 'replace_with_long_random_jwt_secret'
        out = self.ok(self.run_case(f'JWT_SECRET={old}\n', SEGMENT))
        self.assert_new_key(self.one_value(out, 'JWT_SECRET'), old)
        self.assertIn('JWT_SECRET in .env was a public example value. Made a new one; everyone signs in again.',
                      out['stdout'])
        self.assert_not_shown(out, 'replace_with_long', self.one_value(out, 'JWT_SECRET'))

    def test_wabi_jwt_key_the_server_refuses_stops_the_script(self):
        # Two refused values, so no single reason decides the test.
        for old in ('q7-test-only', 'dev-secret-change-in-production'):
            with self.subTest(old=old):
                text = f'WABI_JWT_KEY={old}\nJWT_SECRET={FAKE_JWT_SECRET}\n'
                out = self.run_case(text)
                self.stopped(out, text, ['.env', 'frontend/'])
                self.assertIn('WABI_JWT_KEY in .env is not a sign-in key the server accepts', one_line(out['stderr']))
                self.assertIn('the server will not start', one_line(out['stderr']))
                self.assert_not_shown(out, old, FAKE_JWT_SECRET)

    def test_valid_wabi_jwt_key_is_kept_and_no_jwt_secret_is_written(self):
        line = f'WABI_JWT_KEY={FAKE_WABI_JWT_KEY}'
        out = self.ok(self.run_case(line + '\n', SEGMENT))
        self.assert_kept(out, line, 'WABI_JWT_KEY is not kept as written')
        self.assertFalse('JWT_SECRET' in env_lines(out['env']), 'a JWT_SECRET line was written')
        self.assertEqual(self.sign_in_key_lines(out), [])
        self.assert_not_shown(out, FAKE_WABI_JWT_KEY)

    def test_valid_wabi_jwt_key_leaves_any_jwt_secret_untouched(self):
        for other in ('short', 'replace_with_long_random_jwt_secret'):
            with self.subTest(other=other):
                text = f'JWT_SECRET={other}\nWABI_JWT_KEY={FAKE_WABI_JWT_KEY}\n'
                out = self.ok(self.run_case(text, SEGMENT))
                self.assert_kept(out, text, 'JWT_SECRET or WABI_JWT_KEY changed')
                self.assertEqual(self.sign_in_key_lines(out), [])
                self.assertNotIn('everyone signs in again', out['stdout'])

    def test_public_example_wabi_jwt_key_is_kept_with_a_warning(self):
        line = 'WABI_JWT_KEY=replace_with_long_random_jwt_secret'
        out = self.ok(self.run_case(line + '\n', SEGMENT))
        self.assert_kept(out, line, 'WABI_JWT_KEY is not kept as written')
        self.assertFalse('JWT_SECRET' in env_lines(out['env']), 'a JWT_SECRET line was written')
        warned = [l for l in out['stdout'].splitlines() if 'WABI_JWT_KEY in .env is a public example value' in l]
        self.assertEqual(len(warned), 1, out['stdout'][-1500:])
        self.assertIn('[!]', warned[0])
        self.assert_not_shown(out, 'replace_with_long')

    def test_wabi_jwt_key_on_two_lines_uses_the_last_and_changes_neither(self):
        text = f'WABI_JWT_KEY=q7-test-only\nWABI_JWT_KEY={FAKE_WABI_JWT_KEY}\n'
        out = self.ok(self.run_case(text, SEGMENT))
        self.assert_kept(out, text, 'a WABI_JWT_KEY line changed')
        self.assertEqual(len(env_lines(out['env'])['WABI_JWT_KEY']), 2)
        self.assertFalse('JWT_SECRET' in env_lines(out['env']), 'a JWT_SECRET line was written')
        self.assertIn('WABI_JWT_KEY is on 2 lines in .env; this script changed none of them.', out['stdout'])
        self.assert_not_shown(out, 'q7-test-only', FAKE_WABI_JWT_KEY)

    def test_key_on_two_lines_whose_last_the_server_refuses_stops_the_script(self):
        for name in ('WABI_JWT_KEY', 'JWT_SECRET'):
            with self.subTest(name=name):
                text = f'{name}={FAKE_WABI_JWT_KEY}\n{name}=q7-test-only\n'
                out = self.run_case(text, SEGMENT)
                self.stopped(out, text, ['.env', 'data/', 'data/wabi-server/', 'data/wabi-server/wabidb/',
                                         'data/wabi-server/wabidb/0000.seg', 'frontend/'])
                self.assertIn(f'{name} in .env is not a sign-in key the server accepts', one_line(out['stderr']))
                self.assertIn('on 2 lines', one_line(out['stderr']))
                self.assert_not_shown(out, 'q7-test-only', FAKE_WABI_JWT_KEY)

    def test_jwt_secret_on_two_lines_is_left_alone_and_named(self):
        for last, warned in ((FAKE_JWT_SECRET, False), ('replace_with_long_random_jwt_secret', True)):
            with self.subTest(last=last[:12]):
                text = f'JWT_SECRET=short\nJWT_SECRET={last}\n'
                out = self.ok(self.run_case(text, SEGMENT))
                self.assert_kept(out, text, 'a JWT_SECRET line changed')
                self.assertEqual(len(env_lines(out['env'])['JWT_SECRET']), 2)
                self.assertIn('JWT_SECRET is on 2 lines in .env; this script changed none of them.', out['stdout'])
                self.assertEqual('public example value' in out['stdout'], warned)
                self.assertEqual(self.sign_in_key_lines(out), [])
                self.assert_not_shown(out, FAKE_JWT_SECRET, 'replace_with_long')

    def test_empty_wabi_jwt_key_counts_as_absent_and_both_lines_stay(self):
        text = f'WABI_JWT_KEY=\nJWT_SECRET={FAKE_JWT_SECRET}\n'
        out = self.ok(self.run_case(text, SEGMENT))
        self.assert_kept(out, text, 'WABI_JWT_KEY or JWT_SECRET changed')
        self.assertEqual(len(env_lines(out['env'])['WABI_JWT_KEY']), 1)
        self.assertEqual(self.sign_in_key_lines(out), [])

    def test_empty_wabi_jwt_key_does_not_hide_a_refused_jwt_secret(self):
        # The server reads JWT_SECRET when WABI_JWT_KEY is empty, so the short one is replaced.
        out = self.ok(self.run_case('WABI_JWT_KEY=""\nJWT_SECRET=short\n', SEGMENT))
        self.assert_kept(out, 'WABI_JWT_KEY=""', 'the empty WABI_JWT_KEY line changed')
        self.assert_new_key(self.one_value(out, 'JWT_SECRET'), 'short')
        self.assertIn('everyone signs in again', out['stdout'])

    def test_key_line_compose_may_read_differently_is_never_judged(self):
        # Compose replaces $NAME, reads a backslash in quotes as an escape, reads
        # 'NAME: value' and takes a bare NAME from its own environment, so this
        # script's reading may be wrong: it must not stop, replace the key or
        # add one. That Compose reads these lines so is not checked here.
        for text, name in (('WABI_JWT_KEY=${SIGN_IN_KEY}\n', 'WABI_JWT_KEY'),
                           ('WABI_JWT_KEY="q7\\"test-only"\nJWT_SECRET=short\n', 'WABI_JWT_KEY'),
                           ('WABI_JWT_KEY="q7-test-only\n', 'WABI_JWT_KEY'),
                           ('JWT_SECRET=q7$test\n', 'JWT_SECRET'),
                           ('WABI_JWT_KEY=\nJWT_SECRET="${SIGN_IN_KEY}"\n', 'JWT_SECRET'),
                           ('JWT_SECRET=short\nJWT_SECRET=$SIGN_IN_KEY\n', 'JWT_SECRET'),
                           ('FOO=bar\nWABI_JWT_KEY\n', 'WABI_JWT_KEY'),
                           ('export JWT_SECRET\n', 'JWT_SECRET'),
                           ('JWT_SECRET: q7-test-only\n', 'JWT_SECRET'),
                           ('JWT_SECRET=short\n  WABI_JWT_KEY : q7-test-only\n', 'WABI_JWT_KEY')):
            with self.subTest(text=text):
                out = self.ok(self.run_case(text, SEGMENT))
                self.assert_kept(out, text, 'a sign-in key line changed')
                values = env_lines(out['env'])
                self.assertEqual(len(values.get('JWT_SECRET', [])), text.count('JWT_SECRET='), 'a JWT_SECRET line was added')
                self.assertEqual(self.sign_in_key_lines(out), [])
                self.assertNotIn('everyone signs in again', out['stdout'])
                warned = [l for l in out['stdout'].splitlines() if 'cannot be sure how Compose reads' in l]
                self.assertEqual(len(warned), 1, out['stdout'][-1500:])
                self.assertIn(f'the {name} line in .env', warned[0])
                self.assertIn('[!]', warned[0])
                self.assert_not_shown(out, 'q7', 'SIGN_IN_KEY')

    def test_dollar_in_single_quotes_or_in_a_comment_is_read_as_written(self):
        long_line = "JWT_SECRET='test-only-$ign-in-key-" + 'x' * 30 + "'"
        for line in (long_line, 'JWT_SECRET=' + 'b' * 32 + ' # costs $5'):
            with self.subTest(line=line[:16]):
                out = self.ok(self.run_case(line + '\n', SEGMENT))
                self.assert_kept(out, line, 'JWT_SECRET is not kept as written')
                self.assertNotIn('cannot be sure how Compose reads', out['stdout'])
                self.assertEqual(self.sign_in_key_lines(out), [])
        # A short one in single quotes is certain, so it is replaced as any short key is.
        out = self.ok(self.run_case("JWT_SECRET='q7$test'\n", SEGMENT))
        self.assert_new_key(self.one_value(out, 'JWT_SECRET'), "'q7$test'")
        self.assertIn('everyone signs in again', out['stdout'])

    # No sign-in key in .env

    def test_first_run_writes_both_keys_and_says_so(self):
        out = self.ok(self.run_case(None))
        self.assert_new_key(self.one_value(out, 'JWT_SECRET'), '')
        self.assert_new_key(self.one_value(out, 'TURN_HMAC_KEY'), '')
        self.assertFalse(self.one_value(out, 'JWT_SECRET') == self.one_value(out, 'TURN_HMAC_KEY'))
        self.assertIn(NEW_SIGN_IN_KEY, out['stdout'])
        self.assertIn(NEW_RELAY_KEY + '.', out['stdout'])
        self.assertTrue(out['json']['Result']['RelayOn'])
        self.assert_not_shown(out, self.one_value(out, 'JWT_SECRET'), self.one_value(out, 'TURN_HMAC_KEY'))
        self.assertEqual(out['copies'], [])

    def test_servers_own_key_file_means_no_jwt_secret_is_written(self):
        for text in (None, 'FOO=bar\n'):
            with self.subTest(env=text):
                out = self.ok(self.run_case(text, dict(OWN_KEY, **SEGMENT)))
                self.assertFalse('JWT_SECRET' in env_lines(out['env']), 'a JWT_SECRET line was written')
                self.assertEqual(self.sign_in_key_lines(out), [])
                self.assertIn('data/wabi-server/jwt_secret', out['stdout'])
                self.assertIn('wrote no JWT_SECRET', out['stdout'])
                self.assert_not_shown(out, FAKE_SERVER_KEY)

    def test_empty_jwt_secret_line_stays_empty_next_to_the_servers_own_key(self):
        for line in ('JWT_SECRET=', 'JWT_SECRET=""', 'JWT_SECRET=   '):
            with self.subTest(line=line):
                out = self.ok(self.run_case(line + '\n', OWN_KEY))
                self.assert_kept(out, line, 'the empty JWT_SECRET line changed')
                self.assertEqual(len(env_lines(out['env'])['JWT_SECRET']), 1)
                self.assertEqual(self.sign_in_key_lines(out), [])

    def test_empty_jwt_secret_line_is_filled_on_a_server_without_data(self):
        out = self.ok(self.run_case('FOO=bar\nJWT_SECRET=\n'))
        self.assert_new_key(self.one_value(out, 'JWT_SECRET'), '')
        self.assertTrue(self.raw_lines(out)[1].startswith('JWT_SECRET='), 'the line moved')
        self.assertIn(NEW_SIGN_IN_KEY, out['stdout'])

    def test_data_without_any_sign_in_key_stops_the_script(self):
        data = ['data/', 'data/wabi-server/', 'data/wabi-server/wabidb/', 'data/wabi-server/wabidb/0000.seg']
        # A comment or a longer name is not a sign-in key line.
        for text in ('FOO=bar\n', None, 'JWT_SECRET=\nWABI_JWT_KEY=\n', 'JWT_SECRET=\nJWT_SECRET=\n',
                     '# JWT_SECRET\n#WABI_JWT_KEY: later\nJWT_SECRET_OLD\n'):
            with self.subTest(env=text):
                out = self.run_case(text, SEGMENT)
                self.stopped(out, text, ([] if text is None else ['.env']) + data + ['frontend/'])
                for words in ('This server has data but no sign-in key in .env or data/wabi-server/jwt_secret',
                              'the server will not start like that', '.env.bak-',
                              'everyone then signs in again',
                              '[System.Security.Cryptography.RandomNumberGenerator]'):
                    self.assertIn(words, one_line(out['stderr']))

    def test_anything_but_a_start_up_file_in_the_database_folder_counts_as_data(self):
        # Only exact regular files qualify (bootstrap_guard.rs): a folder or a
        # link with such a name is data, and so is any other file.
        def a_folder(root: pathlib.Path):
            (root / 'data/wabi-server/wabidb/.lock').mkdir(parents=True)

        def a_link(root: pathlib.Path):
            (root / 'data/wabi-server/wabidb').mkdir(parents=True)
            (root / 'data/wabi-server/wabidb/.lock').symlink_to('nowhere')

        def another_name(root: pathlib.Path):
            (root / 'data/wabi-server/wabidb').mkdir(parents=True)
            (root / 'data/wabi-server/wabidb/.wabi-secret-1.tmp.bak').write_bytes(b'')

        for prepare in (a_folder, a_link, another_name):
            with self.subTest(prepare=prepare.__name__):
                out = self.run_case('FOO=bar\n', prepare=prepare)
                self.assertNotEqual(out['code'], 0, 'the script did not stop')
                self.assertTrue(out['env'] == b'FOO=bar\n', '.env changed although the script stopped')
                self.assertIn('This server has data but no sign-in key', one_line(out['stderr']))

    def test_start_up_files_alone_do_not_count_as_data(self):
        files = {'data/wabi-server/wabidb/.lock': b'', 'data/wabi-server/wabidb/.wabi-secret-publication.lock': b'',
                 'data/wabi-server/wabidb/.wabi-secret-0b1c.tmp': b'x', 'data/wabi-server/uploads/a.bin': b'x'}
        for extra in (files, {'data/wabi-server/uploads/a.bin': b'x'}):
            with self.subTest(files=len(extra)):
                out = self.ok(self.run_case('FOO=bar\n', extra))
                self.assert_new_key(self.one_value(out, 'JWT_SECRET'), '')
                self.assertIn(NEW_SIGN_IN_KEY, out['stdout'])
                self.assertNotIn('everyone signs in again', out['stdout'])

    def test_database_folder_that_cannot_be_listed_does_not_stop_the_script(self):
        # Root ignores file permissions, so a file where the folder should be
        # stands in for a folder this user may not list.
        out = self.ok(self.run_case('FOO=bar\n', {'data/wabi-server/wabidb': b'not a folder'}))
        self.assert_new_key(self.one_value(out, 'JWT_SECRET'), '')
        made = self.sign_in_key_lines(out)
        self.assertEqual(len(made), 1, out['stdout'][-1500:])
        self.assertIn('if the server already has accounts, everyone signs in again', made[0])

    def test_server_folder_that_cannot_be_examined_gets_no_new_key(self):
        # A link that points at itself stands in for a folder this user may not
        # enter: the server may have its own key there, and a JWT_SECRET in
        # .env would replace it and sign everyone out.
        def looped(root: pathlib.Path):
            (root / 'data').mkdir()
            (root / 'data/wabi-server').symlink_to('wabi-server')

        out = self.ok(self.run_case('FOO=bar\n', prepare=looped))
        self.assertFalse('JWT_SECRET' in env_lines(out['env']), 'a JWT_SECRET line was written')
        self.assertEqual(self.sign_in_key_lines(out), [])
        self.assertIn('could not look inside data/wabi-server', out['stdout'])
        self.assertIn('wrote no JWT_SECRET', out['stdout'])

    def test_mutation_that_refuses_every_sign_in_key_is_caught(self):
        # Proves the harness runs the key rules: with every sign-in key counted
        # as refused, a usable JWT_SECRET would be replaced.
        original = "    Accepted = ($reason.Length -eq 0)\n"
        text = WINDOWS.read_text()
        self.assertEqual(text.count(original), 1)
        with tempfile.TemporaryDirectory(prefix='wabi-win-mutant-') as tmp:
            mutant = pathlib.Path(tmp) / 'setup-forWindows.ps1'
            mutant.write_text(text.replace(original, "    Accepted = $false\n"))
            out = run_env_files(f'JWT_SECRET={FAKE_JWT_SECRET}\n', self.PUBLIC, True, script=mutant)
        self.assertEqual(out['code'], 0, out['stderr'][-2000:])
        self.assertFalse(env_lines(out['env'])['JWT_SECRET'] == [FAKE_JWT_SECRET], 'the mutant kept the key')
        self.assertIn('everyone signs in again', out['stdout'])


RECORDED_SHAPES = ROOT / 'scripts' / 'tests' / 'fixtures' / 'call-relay-env-shapes.json'
ZERO_WIDTH_SPACE = '\u200b'
# How the next steps begin when they name a relay line the script cannot read for sure.
NOT_CERTAIN = 'This script is not certain what Compose makes of the'
# A line, in any form Compose reads, that the call relay depends on.
RELAY_LINE = re.compile(r'\s*(?:export\s+)?(?:WABI_TURN_\w+|TURN_HMAC_KEY|SETUP_WINDOWS_CALL_RELAY_\w+)\s*(?:[:=]|$)')


@unittest.skipUnless(HAVE_PWSH, 'pwsh not installed')
class WindowsEnvReadingTest(unittest.TestCase):
    """What the script makes of .env lines, and what it leaves alone.

    Fake values only. Each test runs all its cases in one PowerShell process.
    What these cannot prove: how Windows PowerShell 5.1 reads or compares text,
    or that a real server and coturn start with the files.
    """
    PUBLIC = '203.0.113.5'
    URI = f'turn:{PUBLIC}:3478'
    KEYS = f'JWT_SECRET={FAKE_JWT_SECRET}\nTURN_HMAC_KEY={FAKE_RELAY_KEY}\n'
    # The relay as this script itself switched it on.
    OWN_RELAY = (f'WABI_TURN_ENABLED=true\nWABI_TURN_URI={URI}\n'
                 f'SETUP_WINDOWS_CALL_RELAY_SWITCH=true\nSETUP_WINDOWS_CALL_RELAY_URI={URI}\n')

    def setUp(self):
        if PWSH_ERROR:
            self.fail(PWSH_ERROR)

    def run_all(self, cases: dict[str, dict], culture: str = '', script: pathlib.Path | None = None) -> dict[str, dict]:
        """Run the script once for each named case, each in a folder of its own.

        A case holds env (the old .env, text or bytes) and, when they differ from a run
        at a public address with the relay chosen: files, public_ip,
        enable_turn, podman (Podman runs the stack), domain, no_domain_answer
        (nothing was said about a domain), and runs (how often it runs; the last run is
        returned).
        """
        with tempfile.TemporaryDirectory(prefix='wabi-win-reading-') as tmp:
            tmp_path = pathlib.Path(tmp)
            roots, calls = {}, []
            for number, (name, case) in enumerate(cases.items()):
                (tmp_path / str(number)).mkdir()
                roots[name] = make_root(tmp_path / str(number), case.get('env'), case.get('files'))
                arguments = {'Root': str(roots[name]), 'ResolvedDomain': case.get('domain', ''),
                             'ResolvedPublicIp': case.get('public_ip', self.PUBLIC),
                             'EnableTurn': case.get('enable_turn', True), 'ResolvedGiphyApiKey': ''}
                if case.get('podman'):
                    arguments['Podman'] = True
                if case.get('no_domain_answer'):
                    arguments['DomainAnswered'] = False
                calls += [(name, arguments)] * case.get('runs', 1)
            answers = run_functions(tmp_path, [('Write-WabiEnvFiles', arguments) for _, arguments in calls],
                                    culture=culture, script=script)
            outs = {name: answer for (name, _), answer in zip(calls, answers)}
            for name, out in outs.items():
                root = roots[name]
                out['env'] = (root / '.env').read_bytes() if (root / '.env').is_file() else None
                old = cases[name].get('env') or ''
                out['old'] = old if isinstance(old, bytes) else old.encode('utf-8')
                frontend = root / 'frontend' / '.env'
                out['frontend'] = frontend.read_bytes() if frontend.is_file() else None
                out['copies'] = [p.name for p in root.glob('.env.bak-*')]
                caddyfile = root / 'Caddyfile'
                out['caddyfile'] = caddyfile.read_text() if caddyfile.is_file() else None
                out['caddyfile_copies'] = [p.read_text() for p in root.glob('Caddyfile.bak-*')]
                out['text'] = '\n'.join([*out['said'], *(step['Text'] for step in out['next_steps'])])
            return outs

    def ok(self, out: dict) -> dict:
        # The script's own messages never hold a value of .env.
        self.assertFalse(out['stopped'], f'the script stopped: {out["error"][:2000]}')
        self.assertIsNotNone(out['env'], '.env was not written')
        return out

    def assert_stopped(self, out: dict, words: str):
        self.assertTrue(out['stopped'], 'the script did not stop')
        self.assertIn(words, out['error'])
        self.assertTrue((out['env'] or b'') == out['old'], '.env changed although the script stopped')
        self.assertEqual(out['copies'], [])

    def assert_kept(self, out: dict):
        """Every old line is still there, as written and in place. Never prints one."""
        old = out['old'].decode('utf-8').splitlines()
        self.assertTrue(out['env'].decode('utf-8').splitlines()[:len(old)] == old, 'a line that should be kept changed')

    def assert_not_shown(self, out: dict, *values: str):
        for value in values:
            self.assertFalse(value in out['text'] + out['error'], 'the output holds a key or part of one')

    def assert_no_relay_line_changed(self, out: dict):
        """No relay line was changed, added or removed, in either direction."""
        old, new = ([line for line in text.decode('utf-8').splitlines() if RELAY_LINE.match(line)]
                    for text in (out['old'], out['env']))
        self.assertTrue(new == old, 'a relay line changed: ' + ', '.join(
            sorted({RELAY_LINE.match(line).group().strip(' :=') for line in set(new) ^ set(old)})))

    def assert_left_to_the_server(self, out: dict, name: str, relay_on: bool):
        """The run went on, changed no relay line, named the line and did not call the relay off or on by itself."""
        self.ok(out)
        self.assert_kept(out)
        self.assert_no_relay_line_changed(out)
        self.assertEqual(out['result']['RelayOn'], relay_on)
        self.assertEqual(out['result']['RelayReason'], 'unsure')
        self.assertIn('Call relay: this script changed no relay line in .env.', out['text'])
        self.assertIn(f'{NOT_CERTAIN} {name} line in .env', out['text'])

    # Regional settings and characters nobody sees

    def test_thai_regional_settings_change_nothing(self):
        # There a text search that follows the regional settings finds ' #' and
        # '/' at the start of any text.
        cases = {
            'a sign-in key': {'env': self.KEYS, 'files': SEGMENT},
            'the other sign-in key name': {'env': f'WABI_JWT_KEY={FAKE_WABI_JWT_KEY}\n', 'files': SEGMENT},
            'a second run': {'runs': 2},
            "the server's own key file": {'env': f'TURN_HMAC_KEY={FAKE_RELAY_KEY}\n', 'files': OWN_KEY},
        }
        outs = self.run_all(cases, culture='th-TH')
        for name, out in outs.items():
            with self.subTest(case=name):
                self.ok(out)
                self.assert_kept(out)
                if name != 'a second run':
                    self.assertNotIn('Made a new sign-in key', out['text'])
                self.assertEqual(env_lines(out['env'])['WABI_TURN_ENABLED'], ['true'])
        self.assertNotIn('Made a new TURN_HMAC_KEY', outs['a sign-in key']['text'])
        self.assertNotIn('Made a new TURN_HMAC_KEY', outs["the server's own key file"]['text'])
        self.assertIn('.env (unchanged)', outs['a second run']['text'])
        # A $ is still noticed, and a comment is still a comment.
        outs = self.run_all({
            'a key with a $': {'env': 'JWT_SECRET=q7$test\n', 'files': SEGMENT},
            'a $ in a comment': {'env': 'JWT_SECRET=' + 'b' * 32 + ' # costs $5\n', 'files': SEGMENT},
        }, culture='th-TH')
        for name, out in outs.items():
            with self.subTest(case=name):
                self.ok(out)
                self.assert_kept(out)
                self.assertEqual('cannot be sure how Compose reads the JWT_SECRET line' in out['text'],
                                 name == 'a key with a $')

    def test_a_domain_is_read_the_same_under_thai_settings(self):
        values = {'chat.example.org': 'chat.example.org', 'https://chat.example.org/x': 'chat.example.org',
                  'HTTP://Chat.Example.org': 'chat.example.org', 'https.example.org': 'https.example.org',
                  'no': '', 'not a domain': None}
        with tempfile.TemporaryDirectory(prefix='wabi-win-domain-') as tmp:
            answers = run_functions(pathlib.Path(tmp), [('Normalize-DomainValue', {'Value': v}) for v in values],
                                    culture='th-TH')
        for (value, expected), answer in zip(values.items(), answers):
            with self.subTest(value=value):
                self.assertFalse(answer['stopped'], answer['error'])
                self.assertEqual(answer['result'], expected)

    def test_a_public_example_in_capitals_is_known_under_turkish_settings(self):
        # There a capital I is not the capital of i.
        out = self.ok(self.run_all({'example': {'env': 'JWT_SECRET=REPLACE_WITH_LONG_RANDOM_JWT_SECRET\n',
                                                'files': SEGMENT}}, culture='tr-TR')['example'])
        self.assertIn('JWT_SECRET in .env was a public example value. Made a new one', out['text'])

    def test_a_character_nobody_sees_is_part_of_the_value(self):
        # PowerShell's -eq and -ceq skip a zero-width space, a soft hyphen and a
        # byte-order mark; Compose hands them to the server and to coturn.
        for mark in (ZERO_WIDTH_SPACE, '\u00ad', '\ufeff'):
            outs = self.run_all({
                'secret': {'env': f'{self.KEYS}WABI_TURN_SECRET={FAKE_RELAY_KEY}{mark}\n'},
                'switch': {'env': f'{self.KEYS}WABI_TURN_ENABLED=true{mark}\nWABI_TURN_URI={self.URI}\n'},
                'own switch': {'env': self.KEYS + self.OWN_RELAY.replace('ENABLED=true', f'ENABLED=true{mark}')},
                'answer': {'env': f'{self.KEYS}TURN_EXTERNAL_IP={self.PUBLIC}{mark}\n'},
                'sign-in key': {'env': f'JWT_SECRET=dev-secret-change-in-production{mark}\n', 'files': SEGMENT},
            })
            with self.subTest(mark=ascii(mark), case='secret'):
                # coturn would refuse the server's relay passwords.
                out = self.ok(outs['secret'])
                self.assertEqual(env_lines(out['env'])['WABI_TURN_ENABLED'], ['false'])
                self.assertEqual(out['result']['RelayReason'], 'secret-differs')
            for name in ('switch', 'own switch'):
                with self.subTest(mark=ascii(mark), case=name):
                    self.assert_stopped(outs[name], 'The server refuses to start unless it is true or false')
                    self.assertIn('holds a character that may not show here', outs[name]['error'])
            with self.subTest(mark=ascii(mark), case='answer'):
                self.assertTrue(env_lines(self.ok(outs['answer'])['env'])['TURN_EXTERNAL_IP'] == [self.PUBLIC],
                                'the old address is still there')
            with self.subTest(mark=ascii(mark), case='sign-in key'):
                # Not the development key, and long enough: the server accepts it.
                out = self.ok(outs['sign-in key'])
                self.assert_kept(out)
                self.assertNotIn('everyone signs in again', out['text'])

    def test_a_switch_the_server_refuses_is_named_without_its_value(self):
        # Two settings that ended up on one line would show the relay secret.
        start = 'The server refuses to start unless it is true or false.'
        cases = {
            'two settings on one line': ('true WABI_TURN_SECRET=q7-relay-secret', ' It holds more than one word: '),
            'in quotes': ('"true WABI_TURN_SECRET=q7-relay-secret"', ' It holds more than one word: '),
            'joined': ('trueWABI_TURN_SECRET=q7-relay-secret', ' It holds more than one word: '),
            'the secret itself': ('q7relaysecret', ' Fix or delete that line'), 'a word': ('q7', ' Fix or delete that line'),
            'nothing': ('', ' Fix or delete that line'), 'a tab before #': ('false\t# q7', ' It holds more than one word: '),
        }
        outs = self.run_all({name: {'env': f'{self.KEYS}WABI_TURN_ENABLED={value}\n'}
                             for name, (value, _) in cases.items()})
        for name, (_, hint) in cases.items():
            with self.subTest(case=name):
                self.assert_not_shown(outs[name], 'q7')
                self.assert_stopped(outs[name], start + hint)
                self.assertIn('WABI_TURN_ENABLED in .env ' + ('is empty' if name == 'nothing' else 'has a value'),
                              outs[name]['error'])

    def test_a_relay_address_is_shown_only_when_it_looks_like_one(self):
        shown = ('turn:192.0.2.8:3478', 'turns:relay.example:5349', 'turn:[2001:db8::8]:3478')
        hidden = ('q7-relay-secret',)
        # The server does not start with these and the relay on, so the script
        # stops beside a switch of the operator and turns its own off.
        refused = ('turns:relay.example:5349?transport=tcp', 'turn:192.0.2.8:3478 WABI_TURN_SECRET=q7-relay-secret',
                   'turn:192.0.2.8:3478WABI_TURN_SECRET=q7-relay', 'turn:me:q7-relay-secret@relay.example')
        outs = self.run_all({f'{uri}, {switch}': {'env': f'{self.KEYS}WABI_TURN_URI={uri}\nWABI_TURN_ENABLED=true\n{mark}'}
                             for uri in (*shown, *hidden, *refused)
                             for switch, mark in (('by hand', ''), ('own switch', 'SETUP_WINDOWS_CALL_RELAY_SWITCH=true\n'))})
        for name, out in outs.items():
            with self.subTest(case=name):
                self.assert_not_shown(out, 'q7')
                uri, _, switch = name.rpartition(', ')
                if uri in refused and switch == 'by hand':
                    self.assert_stopped(out, 'WABI_TURN_URI in .env is not one the server accepts')
                elif uri in refused:
                    self.ok(out)
                    self.assertTrue(f'\nWABI_TURN_URI={uri}\nWABI_TURN_ENABLED=false\n'.encode() in out['env'],
                                    'the relay lines are not as they should be')
                    self.assertNotIn('relay.example', out['text'])
                else:
                    self.ok(out)
                    self.assert_kept(out)
                    self.assertIn(f'Call relay: on at {uri if uri in shown else "the address in WABI_TURN_URI"}. '
                                  'WABI_TURN_', out['text'])

    def test_other_settings_that_ran_together_are_not_shown(self):
        lost = 'WABI_TURN_SECRET=q7-relay-secret'
        outs = self.run_all({
            'address, answered': {'env': f'{self.KEYS}TURN_EXTERNAL_IP={self.PUBLIC} {lost}\n'},
            'address, not answered': {'env': f'{self.KEYS}TURN_EXTERNAL_IP={self.PUBLIC}{lost}\n', 'public_ip': ''},
            'site, answered': {'env': f'{self.KEYS}FRONTEND_URL=https://old.example {lost}\n', 'domain': 'new.example'},
            'site, not answered': {'env': f'{self.KEYS}FRONTEND_URL=https://old.example{lost}\n', 'no_domain_answer': True},
        })
        for name, out in outs.items():
            with self.subTest(case=name):
                self.assert_not_shown(out, 'q7')
                self.ok(out)
        self.assertIn(f"TURN_EXTERNAL_IP: (not shown) -> '{self.PUBLIC}'", outs['address, answered']['text'])
        self.assertIn('TURN_EXTERNAL_IP in .env stays as it is.', outs['address, not answered']['text'])
        self.assertIn('Call relay: off. TURN_EXTERNAL_IP in .env is not an address other devices can reach.',
                      outs['address, not answered']['text'])
        self.assertIn("FRONTEND_URL: (not shown) -> 'https://new.example'", outs['site, answered']['text'])
        self.assertIn('     the address in FRONTEND_URL in .env', outs['site, not answered']['text'])

    # Lines written without '='

    def test_a_line_without_equals_is_kept_and_nothing_is_added_over_it(self):
        # Compose takes the last line of a name, so an added default would win.
        lines = {'CLOUDFLARE_TUNNEL_TOKEN': 'CLOUDFLARE_TUNNEL_TOKEN: q7-token',
                 'LIVEKIT_API_SECRET': '  LIVEKIT_API_SECRET : q7-secret',
                 'PLUGINS_ENABLED': 'export PLUGINS_ENABLED:true',
                 'WEBHOOK_ALLOWED_HOSTS': 'WEBHOOK_ALLOWED_HOSTS',
                 'FRONTEND_URL': 'FRONTEND_URL: https://q7.example',
                 'TURN_REALM': 'TURN_REALM=first.example\nTURN_REALM: q7.example'}
        case = {'env': self.KEYS + '\n'.join(lines.values()) + '\n',
                'files': {'frontend/.env': 'VITE_TURN_SERVER: q7.example\nVITE_GIPHY_API_KEY: q7-giphy\n'}}
        outs = self.run_all({'once': case, 'twice': dict(case, runs=2)})
        for name, out in outs.items():
            self.ok(out)
            self.assert_kept(out)
            values = env_lines(out['env'])
            for key in lines:
                with self.subTest(run=name, key=key):
                    self.assertEqual(values.get(key, []), ['first.example'] if key == 'TURN_REALM' else [],
                                     'a line was added or changed')
                    named = [line for line in out['said'] if f"{key} in .env is written without '='" in line]
                    self.assertEqual(len(named), 1)
                    self.assertIn('[!]', named[0])
            for key in ('VITE_TURN_SERVER', 'VITE_GIPHY_API_KEY'):
                with self.subTest(run=name, key=key):
                    self.assertIn(f"{key} in frontend/.env is written without '='", out['text'])
            self.assert_not_shown(out, 'q7')
        self.assertIn('.env (unchanged)', outs['twice']['text'])
        self.assertIn('frontend/.env (unchanged)', outs['twice']['text'])

    def test_an_equals_line_after_one_without_is_still_the_line_in_force(self):
        # Earlier versions of this script added such lines, so installs have both.
        outs = self.run_all({
            'answer': {'env': f'{self.KEYS}TURN_REALM: q7.example\nTURN_REALM=old.example\n'},
            'relay stays on': {'env': f'{self.KEYS}WABI_TURN_ENABLED: false\n{self.OWN_RELAY}'},
            'relay goes off': {'env': f'{self.KEYS}WABI_TURN_ENABLED: false\n{self.OWN_RELAY}', 'enable_turn': False},
            'relay key': {'env': f'JWT_SECRET={FAKE_JWT_SECRET}\nTURN_HMAC_KEY: q7\nTURN_HMAC_KEY={FAKE_RELAY_KEY}\n'},
        })
        self.assertEqual(env_lines(self.ok(outs['answer'])['env'])['TURN_REALM'], [self.PUBLIC])
        for name, switch in (('relay stays on', 'true'), ('relay goes off', 'false'), ('relay key', 'true')):
            with self.subTest(case=name):
                self.assertEqual(env_lines(self.ok(outs[name])['env'])['WABI_TURN_ENABLED'], [switch])
                self.assertNotIn(NOT_CERTAIN, outs[name]['text'])

    def test_a_relay_switch_without_equals_is_never_overridden(self):
        cases = {}
        for line in ('WABI_TURN_ENABLED: false', 'WABI_TURN_ENABLED:0', 'export WABI_TURN_ENABLED : false',
                     'WABI_TURN_ENABLED: true', 'WABI_TURN_ENABLED'):
            for turn in (True, False):
                cases[f'{line}, relay {"chosen" if turn else "not chosen"}'] = {
                    'env': f'{self.KEYS}{line}\n', 'enable_turn': turn}
        for name, out in self.run_all(cases).items():
            with self.subTest(case=name):
                self.assert_left_to_the_server(out, 'WABI_TURN_ENABLED', relay_on=False)
                self.assertIn('Kept as you wrote them in .env: WABI_TURN_ENABLED.', out['text'])

    def test_a_relay_address_without_equals_is_never_overridden(self):
        line = 'WABI_TURN_URI: turn:192.0.2.77:3478'
        outs = self.run_all({
            'no switch': {'env': f'{self.KEYS}{line}\n'},
            'switch by hand': {'env': f'{self.KEYS}WABI_TURN_ENABLED=true\n{line}\n'},
        })
        self.assert_left_to_the_server(outs['no switch'], 'WABI_TURN_URI', relay_on=False)
        # The server gets the address from Compose and starts, so this must not stop.
        out = self.ok(outs['switch by hand'])
        self.assert_kept(out)
        self.assert_no_relay_line_changed(out)
        self.assertEqual(out['result']['RelayReason'], 'hand-on')
        self.assertIn('  Call relay: on. WABI_TURN_ENABLED in .env is on (set by you)', out['text'])
        self.assertIn(f'{NOT_CERTAIN} WABI_TURN_URI line in .env', out['text'])
        for out in outs.values():
            self.assert_not_shown(out, '192.0.2.77')

    # A relay secret or relay key this script cannot read for sure

    UNSURE_SECRETS = ('WABI_TURN_SECRET=${TURN_HMAC_KEY}', 'WABI_TURN_SECRET="${TURN_HMAC_KEY}"',
                      'WABI_TURN_SECRET=$NOPE', 'WABI_TURN_SECRET="q7\\"q7"', 'WABI_TURN_SECRET:',
                      'WABI_TURN_SECRET: q7-another-secret', 'export WABI_TURN_SECRET')

    def test_a_working_relay_stays_on_beside_a_secret_that_is_not_plain(self):
        # Compose reads the first one as TURN_HMAC_KEY itself, so that relay works.
        outs = self.run_all({line: {'env': f'{self.KEYS}{line}\n{self.OWN_RELAY}'} for line in self.UNSURE_SECRETS})
        for line, out in outs.items():
            with self.subTest(line=line):
                self.assert_left_to_the_server(out, 'WABI_TURN_SECRET', relay_on=True)
                self.assertIn('WABI_TURN_ENABLED is on.', out['text'])
                self.assertNotIn('differs from TURN_HMAC_KEY', out['text'])
                self.assertNotIn('Delete', out['text'])
                self.assert_not_shown(out, 'NOPE', 'q7', '${TURN_HMAC_KEY}')

    def test_the_relay_is_not_switched_on_beside_a_secret_that_is_not_plain(self):
        # Compose reads some of these as empty, and the server then refuses to
        # start with the relay on.
        off = ('WABI_TURN_ENABLED=false\nSETUP_WINDOWS_CALL_RELAY_SWITCH=false\n', '')
        outs = self.run_all({f'{line}, {"no switch" if not own else "own switch off"}':
                             {'env': f'{self.KEYS}{line}\n{own}'} for line in self.UNSURE_SECRETS for own in off})
        for name, out in outs.items():
            with self.subTest(case=name):
                self.assert_left_to_the_server(out, 'WABI_TURN_SECRET', relay_on=False)
                self.assertIn('WABI_TURN_ENABLED is not set.' if 'no switch' in name else 'WABI_TURN_ENABLED is off.',
                              out['text'])
                self.assert_not_shown(out, 'NOPE', 'q7', '${TURN_HMAC_KEY}')

    def test_a_hand_set_relay_is_left_alone_beside_a_secret_that_is_not_plain(self):
        outs = self.run_all({line: {'env': f'{self.KEYS}{line}\nWABI_TURN_ENABLED=true\nWABI_TURN_URI={self.URI}\n'}
                             for line in self.UNSURE_SECRETS})
        for line, out in outs.items():
            with self.subTest(line=line):
                self.ok(out)
                self.assert_kept(out)
                self.assert_no_relay_line_changed(out)
                self.assertEqual(out['result']['RelayReason'], 'hand-on')
                self.assertFalse(out['result']['RelaySecretDiffers'])
                self.assertIn(f'{NOT_CERTAIN} WABI_TURN_SECRET line in .env', out['text'])

    def test_saying_no_to_the_relay_still_switches_the_scripts_own_relay_off(self):
        # The operator's own answer; what the secret holds does not matter then.
        out = self.ok(self.run_all({'off': {'env': f'{self.KEYS}{self.UNSURE_SECRETS[0]}\n{self.OWN_RELAY}',
                                            'enable_turn': False}})['off'])
        values = env_lines(out['env'])
        self.assertEqual(values['WABI_TURN_ENABLED'], ['false'])
        self.assertNotIn('WABI_TURN_URI', values)
        self.assertEqual(values['WABI_TURN_SECRET'], ['${TURN_HMAC_KEY}'])
        self.assertIn('Call relay: off. You chose not to run one.', out['text'])

    def test_a_relay_key_without_equals_is_not_an_empty_key(self):
        keys = f'JWT_SECRET={FAKE_JWT_SECRET}\nTURN_HMAC_KEY: {FAKE_RELAY_KEY}\n'
        outs = self.run_all({'own relay on': {'env': keys + self.OWN_RELAY}, 'no switch': {'env': keys}})
        for name, out in outs.items():
            with self.subTest(case=name):
                self.assert_left_to_the_server(out, 'TURN_HMAC_KEY', relay_on=name == 'own relay on')
                self.assertNotIn('Made a new TURN_HMAC_KEY', out['text'])
                self.assert_not_shown(out, FAKE_RELAY_KEY)

    def test_the_address_of_an_earlier_run_is_pointed_out_when_it_stays(self):
        line = 'TURN_EXTERNAL_IP: 192.0.2.77'
        outs = self.run_all({
            'new address': {'env': f'{self.KEYS}{self.UNSURE_SECRETS[0]}\n{self.OWN_RELAY}', 'public_ip': '198.51.100.4'},
            'same address': {'env': f'{self.KEYS}{self.UNSURE_SECRETS[0]}\n{self.OWN_RELAY}'},
            "coturn's address, own relay on": {'env': f'{self.KEYS}{line}\n{self.OWN_RELAY}'},
            "coturn's address, no switch": {'env': f'{self.KEYS}{line}\n'},
        })
        words = f'WABI_TURN_URI in .env still has the address an earlier run wrote ({self.URI}).'
        for name, out in outs.items():
            with self.subTest(case=name):
                self.assert_left_to_the_server(
                    out, 'TURN_EXTERNAL_IP' if name.startswith('coturn') else 'WABI_TURN_SECRET', relay_on='no switch' not in name)
                self.assertEqual(words in out['text'], name == 'new address')
                self.assert_not_shown(out, '192.0.2.77')

    def test_a_relay_that_is_on_with_no_address_still_stops_the_script(self):
        # Certain, whatever the other line holds: the server refuses to start.
        for address in ('', 'WABI_TURN_URI=\n'):
            env = (f'{self.KEYS}{self.UNSURE_SECRETS[0]}\nWABI_TURN_ENABLED=true\n{address}'
                   'SETUP_WINDOWS_CALL_RELAY_SWITCH=true\n')
            with self.subTest(address=address):
                self.assert_stopped(self.run_all({'one': {'env': env}})['one'], 'WABI_TURN_URI is empty or missing')

    # A $ in TURN_HMAC_KEY: Compose replaces $NAME, usually with nothing
    UNSURE_KEYS = ('TURN_HMAC_KEY=$uperSecretRelayPassword2024', 'TURN_HMAC_KEY="$uperSecretRelayPassword2024"',
                   'TURN_HMAC_KEY=${RELAY_KEY}', 'TURN_HMAC_KEY=q7\nTURN_HMAC_KEY=$uperSecretRelayPassword2024')

    def key_env(self, line: str, rest: str = '') -> str:
        return f'JWT_SECRET={FAKE_JWT_SECRET}\nRELAY_KEY={FAKE_RELAY_KEY}\n{line}\n{rest}'

    def assert_key_named_once(self, out: dict, line: str):
        named = [said for said in out['said'] if 'cannot be sure how Compose reads the TURN_HMAC_KEY line in .env' in said]
        self.assertEqual(len(named), 1)
        self.assertNotIn('Made a new TURN_HMAC_KEY', out['text'])
        self.assertEqual('TURN_HMAC_KEY is on 2 lines in .env' in out['text'], '\n' in line)
        self.assert_not_shown(out, 'uperSecret', '{RELAY_KEY}', 'q7', FAKE_RELAY_KEY)

    def test_the_relay_is_not_switched_on_beside_a_key_that_is_not_plain(self):
        # Compose reads the first two as empty: with the relay on the server
        # would refuse to start, and it starts today.
        outs = self.run_all({line: {'env': self.key_env(line)} for line in self.UNSURE_KEYS})
        for line, out in outs.items():
            with self.subTest(line=line):
                self.assert_left_to_the_server(out, 'TURN_HMAC_KEY', relay_on=False)
                self.assert_key_named_once(out, line)
        # In single quotes the $ is an ordinary character.
        out = self.ok(self.run_all({'one': {'env': self.key_env("TURN_HMAC_KEY='$uperSecretRelayPassword2024'")}})['one'])
        self.assert_kept(out)
        self.assertEqual(env_lines(out['env'])['WABI_TURN_ENABLED'], ['true'])
        self.assertNotIn(NOT_CERTAIN, out['text'])
        self.assertNotIn('cannot be sure', out['text'])

    def test_a_working_relay_stays_on_beside_a_key_that_is_not_plain(self):
        # TURN_HMAC_KEY=${RELAY_KEY} works: coturn and the server get one key.
        cases = {}
        for line in self.UNSURE_KEYS:
            cases[f'own relay, {line}'] = {'env': self.key_env(line, self.OWN_RELAY)}
            cases[f'set by hand, {line}'] = {
                'env': self.key_env(line, f'WABI_TURN_ENABLED=true\nWABI_TURN_URI={self.URI}\n')}
        for name, out in self.run_all(cases).items():
            with self.subTest(case=name):
                if name.startswith('own'):
                    self.assert_left_to_the_server(out, 'TURN_HMAC_KEY', relay_on=True)
                else:
                    self.ok(out)
                    self.assert_kept(out)
                    self.assert_no_relay_line_changed(out)
                    self.assertEqual(out['result']['RelayReason'], 'hand-on')
                self.assert_key_named_once(out, name.split(', ', 1)[1])

    # TURN_HMAC_KEY on several lines: this script changes none of them
    FAULTY_KEYS = {'REPLACE_ME_openssl_rand_base64_32': 'a public example value',
                   '<paste-a-key-here>': 'a placeholder',
                   '"q7 words"': 'a key with a character the bundled relay refuses'}

    def two_keys(self, last: str, rest: str = '') -> dict:
        return {'env': f'JWT_SECRET={FAKE_JWT_SECRET}\nTURN_HMAC_KEY=q7-first-key\nTURN_HMAC_KEY={last}\n{rest}'}

    def test_the_relay_is_not_switched_on_beside_a_faulty_key_on_several_lines(self):
        own_off = 'WABI_TURN_ENABLED=false\nSETUP_WINDOWS_CALL_RELAY_SWITCH=false\n'
        cases = {f'{last}, {"own switch off" if rest else "no switch"}': (words, self.two_keys(last, rest))
                 for last, words in self.FAULTY_KEYS.items() for rest in ('', own_off)}
        outs = self.run_all({name: case for name, (_, case) in cases.items()})
        for name, (words, _) in cases.items():
            with self.subTest(case=name):
                out = self.ok(outs[name])
                self.assertEqual(env_lines(out['env'])['WABI_TURN_ENABLED'], ['false'])
                self.assertNotIn('WABI_TURN_URI', env_lines(out['env']))
                self.assertEqual(len(env_lines(out['env'])['TURN_HMAC_KEY']), 2)
                self.assertIn('Call relay: off. TURN_HMAC_KEY is on more than one line in .env and the last one, '
                              f'which counts, is {words}.', out['text'])
                self.assert_not_shown(out, 'q7', 'REPLACE_ME', 'paste-a-key')

    def test_a_relay_that_is_on_stays_on_beside_a_faulty_key_on_several_lines(self):
        # coturn takes the public example key, so calls work today.
        outs = self.run_all({last: self.two_keys(last, self.OWN_RELAY) for last in self.FAULTY_KEYS})
        for last, out in outs.items():
            with self.subTest(last=last):
                self.ok(out)
                self.assert_kept(out)
                self.assert_no_relay_line_changed(out)
                self.assertTrue(out['result']['RelayOn'])
                self.assertIn(f'TURN_HMAC_KEY is on 2 lines in .env; this script changed none of them. '
                              f'The last one ', out['text'])

    def test_a_relay_that_is_on_with_no_key_stops_the_script(self):
        by_hand = f'WABI_TURN_ENABLED=true\nWABI_TURN_URI={self.URI}\n'
        outs = self.run_all({
            'set by hand': self.two_keys('', by_hand),
            'set by hand, blanks in quotes': self.two_keys('"  "', by_hand),
            # The secret the server uses is there, so it starts.
            'with a secret': self.two_keys('', by_hand + f'WABI_TURN_SECRET={FAKE_RELAY_KEY}\n'),
            'with a secret that is not plain': self.two_keys('', by_hand + 'WABI_TURN_SECRET=${RELAY_KEY}\n'),
            'off': self.two_keys('', by_hand.replace('=true', '=false')),
            # The script's own switch: it can switch that off by itself.
            'own relay': self.two_keys('', self.OWN_RELAY),
        })
        for name, out in outs.items():
            with self.subTest(case=name):
                if name in ('set by hand', 'set by hand, blanks in quotes'):
                    self.assert_stopped(out, 'WABI_TURN_ENABLED is true in .env but TURN_HMAC_KEY is on 2 lines and the '
                                             'last one, which counts, is empty. The server refuses to start like that.')
                    self.assert_not_shown(out, 'q7')
                else:
                    self.ok(out)
        self.assertEqual(env_lines(outs['own relay']['env'])['WABI_TURN_ENABLED'], ['false'])
        self.assertEqual(outs['own relay']['result']['RelayReason'], 'key-empty')

    # A relay switch or address this script cannot read for sure

    def test_a_recorded_line_is_read_as_compose_reads_it_or_not_called_sure(self):
        # Recorded from the real Docker Compose CLI; see the file.
        shapes = json.loads(RECORDED_SHAPES.read_text())['shapes']
        with tempfile.TemporaryDirectory(prefix='wabi-win-shapes-') as tmp:
            files = []
            for number, shape in enumerate(shapes):
                files.append(pathlib.Path(tmp) / f'{number}.env')
                files[-1].write_bytes(shape['env'].encode('latin-1'))
            answers = run_functions(pathlib.Path(tmp), [('Get-TestKeyReadings', {'Path': str(f)}) for f in files])
        sure = 0
        for shape, answer in zip(shapes, answers):
            self.assertFalse(answer['stopped'], answer['error'])
            if 'server' not in shape['compose']:
                continue   # Compose refuses the whole file.
            for name, reading in answer['result'].items():
                with self.subTest(shape=shape['name'], name=name):
                    if reading['Sure']:
                        sure += 1
                        self.assertEqual(reading['Value'] if reading['Count'] else None,
                                         shape['compose']['server'].get(name))
        self.assertGreater(sure, 300)

    def test_a_relay_switch_that_is_not_plain_never_stops_the_script(self):
        # The server gets the value Compose puts there, and starts.
        lines = ('WABI_TURN_ENABLED=${RELAY}', 'WABI_TURN_ENABLED="${RELAY}"', 'WABI_TURN_ENABLED=$RELAY',
                 'WABI_TURN_ENABLED=${NOT_SET:-false}', 'WABI_TURN_ENABLED=maybe\nWABI_TURN_ENABLED=${RELAY}')
        cases = {f'{line}, relay {"chosen" if turn else "not chosen"}': {
            'env': f'{self.KEYS}RELAY=true\n{line}\nWABI_TURN_URI={self.URI}\n', 'enable_turn': turn}
            for line in lines for turn in (True, False)}
        for name, out in self.run_all(cases).items():
            with self.subTest(case=name):
                self.assert_left_to_the_server(out, 'WABI_TURN_ENABLED', relay_on=False)
                self.assertNotRegex(out['text'], r'WABI_TURN_ENABLED is (?:on|off|not set)\.')
                self.assert_not_shown(out, '{RELAY', '$RELAY', 'NOT_SET')

    def test_a_relay_address_that_is_not_plain_is_left_to_the_server(self):
        line = 'WABI_TURN_URI=turn:${RELAY_HOST}:3478'
        env = f'{self.KEYS}RELAY_HOST={self.PUBLIC}\n'
        outs = self.run_all({
            'no switch': {'env': f'{env}{line}\n'},
            'own switch on': {'env': f'{env}{self.OWN_RELAY}'.replace(f'WABI_TURN_URI={self.URI}', line)},
            'switch by hand': {'env': f'{env}WABI_TURN_ENABLED=true\n{line}\n'},
        })
        for name in ('no switch', 'own switch on'):
            with self.subTest(case=name):
                self.assert_left_to_the_server(outs[name], 'WABI_TURN_URI', relay_on=name == 'own switch on')
        out = self.ok(outs['switch by hand'])
        self.assert_no_relay_line_changed(out)
        self.assertIn('  Call relay: on. WABI_TURN_ENABLED in .env is on (set by you)', out['text'])
        self.assertIn(f'{NOT_CERTAIN} WABI_TURN_URI line in .env', out['text'])
        for out in outs.values():
            self.assert_not_shown(out, 'RELAY_HOST')

    def test_blanks_round_the_switch_word_do_not_stop_the_script(self):
        # Inside quotes Compose keeps them; the server ignores them.
        for word, on in (('"true "', True), ("' False'", False), ('"\u00a01"', True)):
            with self.subTest(word=ascii(word)):
                out = self.ok(self.run_all({'one': {
                    'env': f'{self.KEYS}WABI_TURN_ENABLED={word}\nWABI_TURN_URI={self.URI}\n'}})['one'])
                self.assert_no_relay_line_changed(out)
                self.assertEqual(out['result']['RelayReason'], 'hand-on' if on else 'hand-off')

    def test_a_line_podman_reads_differently_only_stops_the_script_under_docker(self):
        # podman-compose reads a comment there and the server starts. 'podman
        # compose' may hand over to either program, so it is never certain.
        relay = f'WABI_TURN_ENABLED=false\t# off\nWABI_TURN_URI={self.URI}\n'
        no_key = f'WABI_JWT_KEY=\t# not used\nJWT_SECRET={FAKE_JWT_SECRET}\nTURN_HMAC_KEY={FAKE_RELAY_KEY}\n'
        outs = self.run_all({
            'switch, docker': {'env': self.KEYS + relay},
            'switch, podman': {'env': self.KEYS + relay, 'podman': True},
            'name in single quotes, docker': {'env': f"{self.KEYS}RELAY=false\nWABI_TURN_ENABLED='${{RELAY}}'\n"},
            'name in single quotes, podman': {'env': f"{self.KEYS}RELAY=false\nWABI_TURN_ENABLED='${{RELAY}}'\n",
                                              'podman': True},
            'sign-in key, docker': {'env': no_key, 'files': SEGMENT},
            'sign-in key, podman': {'env': no_key, 'files': SEGMENT, 'podman': True},
            'refused by both': {'env': f'{self.KEYS}WABI_TURN_ENABLED=maybe # x\n', 'podman': True},
            'plain lines, podman': {'podman': True, 'env': f'{self.KEYS}WABI_TURN_SECRET="{FAKE_RELAY_KEY}" # same\n'
                                                           + self.OWN_RELAY.replace('=true\nW', '=true # on\nW', 1)},
        })
        self.assert_stopped(outs['switch, docker'], 'The server refuses to start unless it is true or false')
        self.assert_left_to_the_server(outs['switch, podman'], 'WABI_TURN_ENABLED', relay_on=False)
        self.assertIn('Podman and Docker read it differently', outs['switch, podman']['text'])
        # podman-compose replaces ${NAME} inside single quotes too.
        self.assert_stopped(outs['name in single quotes, docker'], 'The server refuses to start unless it is')
        self.assert_left_to_the_server(outs['name in single quotes, podman'], 'WABI_TURN_ENABLED', relay_on=False)
        self.assert_stopped(outs['sign-in key, docker'], 'WABI_JWT_KEY in .env is not a sign-in key the server accepts')
        out = self.ok(outs['sign-in key, podman'])
        self.assert_kept(out)
        self.assertIn('This script cannot be sure how Compose reads the WABI_JWT_KEY line in .env: '
                      'Podman and Docker read it differently', out['text'])
        self.assert_stopped(outs['refused by both'], 'The server refuses to start unless it is true or false')
        out = self.ok(outs['plain lines, podman'])
        self.assert_kept(out)
        self.assertTrue(out['result']['RelayOn'])
        self.assertNotIn(NOT_CERTAIN, out['text'])

    def test_the_script_knows_which_program_runs_the_stack(self):
        # The whole script, with a stand-in that answers 'compose version'.
        env_text = f'{self.KEYS}WABI_TURN_ENABLED=false\t# off\n'
        for program in ('podman', 'docker'):
            with self.subTest(program=program), tempfile.TemporaryDirectory(prefix='wabi-win-top-') as tmp:
                root = make_root(pathlib.Path(tmp), env_text, {'docker-compose.yml': 'services: {}\n'})
                tools = pathlib.Path(tmp) / 'bin'
                tools.mkdir()
                (tools / program).write_text('#!/bin/sh\nexit 0\n')
                (tools / program).chmod(0o755)
                # A closed port: the address look-up must not leave this machine.
                closed = 'http://127.0.0.1:9'
                done = run_pwsh(WINDOWS, '-OutputRoot', str(root), '-PublicIp', self.PUBLIC, '-NonInteractive',
                                PATH=str(tools), HTTPS_PROXY=closed, https_proxy=closed, NO_PROXY='', no_proxy='')
                changed = (root / '.env').read_text() != env_text
                if program == 'podman':
                    self.assertEqual(done.returncode, 0, done.stderr[-2000:])
                    self.assertIn(f'{NOT_CERTAIN} WABI_TURN_ENABLED line in .env', done.stdout)
                    self.assertIn('podman compose --profile turn up -d --build', done.stdout)
                else:
                    self.assertNotEqual(done.returncode, 0, 'the script did not stop')
                    self.assertIn('The server refuses to start unless it is true or false', one_line(done.stderr))
                    self.assertFalse(changed, '.env changed although the script stopped')

    # A quoted value that runs over several lines

    def test_an_answer_on_several_lines_is_left_alone_and_named(self):
        # Compose reads the whole block; with only its first line replaced it
        # refused the file.
        blocks = {'in double quotes': 'ALLOWED_ORIGINS="http://a.example,\nhttp://b.example"',
                  'in single quotes': "export ALLOWED_ORIGINS = 'http://a.example,\n\nhttp://b.example' # both",
                  'past an escaped quote': 'ALLOWED_ORIGINS="http://a.example\\"\nhttp://b.example"',
                  'past a backslash at the end': 'ALLOWED_ORIGINS="http://a.example\\\nhttp://b.example"'}
        outs = self.run_all({name: {'env': f'{self.KEYS}{block}\nFOO=bar\n'} for name, block in blocks.items()})
        for name, out in outs.items():
            with self.subTest(case=name):
                self.ok(out)
                self.assert_kept(out)
                self.assertEqual(out['env'].count(b'ALLOWED_ORIGINS'), 1)
                self.assertIn('ALLOWED_ORIGINS in .env runs over several lines; this script changed none of them.',
                              out['text'])

    def test_a_line_inside_a_quoted_text_is_not_a_setting(self):
        inside = ('first\nPUBLIC_URL=inside\nWABI_TURN_ENABLED=maybe\nWABI_TURN_URI=turn:192.0.2.1:3478\n'
                  'SETUP_WINDOWS_CALL_RELAY_URI=turn:192.0.2.1:3478\nJWT_SECRET=short\nTURN_EXTERNAL_IP: inside\nlast')
        blocks = {'plain': f'NOTE="{inside}"', 'single quotes and a comment': f"NOTE='{inside}' # mine",
                  'written with a colon': f'NOTE: "{inside}"', 'a name with a dot': f'my.note="{inside}"',
                  'with another quote inside': f'NOTE="{inside}\n\'"'}
        cases = {f'{name}, relay {"chosen" if turn else "not chosen"}': {
            'env': f'{self.KEYS}{block}\nFOO=bar\n', 'enable_turn': turn, 'files': SEGMENT}
            for name, block in blocks.items() for turn in (True, False)}
        for name, out in self.run_all(cases).items():
            with self.subTest(case=name):
                self.ok(out)
                self.assert_kept(out)
                added = env_lines(out['env'][len(out['old']):])
                self.assertEqual(added['PUBLIC_URL'], added['FRONTEND_URL'])
                self.assertEqual(added['TURN_EXTERNAL_IP'], [self.PUBLIC])
                self.assertEqual(added['WABI_TURN_ENABLED'], ['true' if cases[name]['enable_turn'] else 'false'])
                self.assertEqual(out['result']['RelayOn'], cases[name]['enable_turn'])
                self.assertNotIn('JWT_SECRET', added)

    def test_this_scripts_own_lines_on_several_lines_are_left_alone(self):
        address = 'TURN_EXTERNAL_IP="203.0.113.5\n"'
        mark = f'SETUP_WINDOWS_CALL_RELAY_URI="{self.URI}\n"'
        outs = self.run_all({
            'relay address': {'env': f'{self.KEYS}{address}\n'},
            'mark, relay not chosen': {'enable_turn': False, 'env': self.KEYS + self.OWN_RELAY.replace(
                f'SETUP_WINDOWS_CALL_RELAY_URI={self.URI}', mark)},
        })
        # The relay would run at an address this script did not write.
        self.assert_left_to_the_server(outs['relay address'], 'TURN_EXTERNAL_IP', relay_on=False)
        out = self.ok(outs['mark, relay not chosen'])
        self.assertIn(mark.encode(), out['env'])
        self.assertIn('SETUP_WINDOWS_CALL_RELAY_URI in .env runs over several lines; this script changed none of them.',
                      out['text'])
        self.assertEqual(env_lines(out['env'])['WABI_TURN_ENABLED'], ['false'])

    def test_a_quote_that_is_never_closed_hides_no_later_line(self):
        # Compose refuses such a file; podman-compose skips only that line.
        env = f'{self.KEYS}NOTE="the cat\'s\nPUBLIC_URL=http://old.example\nTURN_EXTERNAL_IP=192.0.2.9\n'
        out = self.ok(self.run_all({'one': {'env': env}})['one'])
        self.assertEqual(env_lines(out['env'])['TURN_EXTERNAL_IP'], [self.PUBLIC])
        self.assertEqual(env_lines(out['env'])['PUBLIC_URL'], env_lines(out['env'])['FRONTEND_URL'])

    # Bytes and line ends of the lines this script does not change

    def test_text_that_is_not_utf8_stays_as_it_was(self):
        # Saved in the system code page. Compose reads such a file, so it is no
        # reason to stop.
        kept = b'# caf\xe9 note\r\nSMTP_PASSWORD=p\xe4ss \xa4\x85\x81\r\n\xe9=1\r\n'
        out = self.ok(self.run_all({'one': {
            'env': kept + b'TURN_REALM=caf\xe9.example\r\n' + self.KEYS.replace('\n', '\r\n').encode()}})['one'])
        self.assertTrue(out['env'].startswith(kept), 'a line that should be kept changed')
        self.assertIn(b'\r\nTURN_REALM=203.0.113.5\r\n', out['env'])

    def test_a_short_key_with_accents_is_not_counted_byte_by_byte(self):
        # 8 letters, 16 bytes; read as one character per byte and counted again
        # as UTF-8 it would be 32, and the server refuses it.
        for letters, kept in ((8, False), (16, True)):
            with self.subTest(letters=letters):
                line = f'JWT_SECRET={chr(0xe9) * letters}'
                out = self.ok(self.run_all({'one': {'env': f'{line}\nTURN_HMAC_KEY={FAKE_RELAY_KEY}\n',
                                                    'files': SEGMENT}})['one'])
                self.assertEqual(line.encode() in out['env'], kept)
                self.assertEqual('everyone signs in again' in out['text'], not kept)

    def test_every_kept_line_keeps_its_own_line_end(self):
        # Compose keeps a CR that has no LF, and the line ends inside quotes.
        kept = b'FOO=a\rb\r\nA=1\nNOTE="first\nsecond\r\nlast"\r\n# note\rPUBLIC_URL=not a setting\n'
        for final in (b'B=2\r\n', b'B=2\n', b'B=2'):
            with self.subTest(final=final):
                out = self.ok(self.run_all({'one': {'env': self.KEYS.encode() + kept + final}})['one'])
                old = self.KEYS.encode() + kept + b'B=2'
                self.assertTrue(out['env'].startswith(old + (final[3:] or b'\r\n')), 'a kept line changed')
                added = out['env'][len(old):].lstrip()
                self.assertIn(b'\r\nPUBLIC_URL=http', b'\r\n' + added)
                self.assertFalse(b'\n' in added.replace(b'\r\n', b''), 'a bare LF was added')
                self.assertEqual(out['env'].endswith(b'\n'), final != b'B=2')

    def test_a_utf16_file_is_read_and_saved_as_utf8(self):
        # As Windows PowerShell's > writes it. Compose refuses such a file.
        for encoding in ('utf-16', 'utf-8-sig'):
            with self.subTest(encoding=encoding):
                text = f'{self.KEYS}# caf\u00e9\nWABI_TURN_ENABLED=false\n'
                case = {'env': text.replace('\n', '\r\n').encode(encoding)}
                once, twice = self.run_all({'one': case, 'two': {**case, 'runs': 2}}).values()
                self.ok(once)
                self.assertTrue(once['env'].startswith(text.replace('\n', '\r\n').encode('utf-8')))
                self.assertEqual(once['result']['RelayReason'], 'hand-off')
                self.assertEqual('.env was saved as UTF-16; this script saved it as UTF-8, which Compose reads.'
                                 in once['text'], encoding == 'utf-16')
                self.assertTrue(twice['env'] == once['env'], 'the second run changed .env')
        # Also when nothing else changes.
        done = once['env'].decode('utf-8')
        out = self.ok(self.run_all({'one': {'env': done.encode('utf-16')}})['one'])
        self.assertTrue(out['env'] == done.encode('utf-8'), '.env is not the same text in UTF-8')
        self.assertEqual(len(out['copies']), 1)

    # A note after a value this script changes

    def test_a_note_after_a_changed_value_stays(self):
        # What follows the name and '=', before and after; Compose starts a
        # comment only at a space and '#'.
        cases = {
            b'192.0.2.9 # behind nginx, ask Bob': b'203.0.113.5 # behind nginx, ask Bob',
            b'192.0.2.9\t  # note # two': b'203.0.113.5\t  # note # two',
            b'"192.0.2.9" # note': b'203.0.113.5 # note',
            b"'192.0.2.9'# note": b'203.0.113.5 # note',
            b'"a # \\" b"\t# note': b'203.0.113.5\t # note',
            b' # fill this in': b'203.0.113.5 # fill this in',
            b'caf\xc3\xa0 # caf\xe9 \xc3\xa0': b'203.0.113.5 # caf\xe9 \xc3\xa0',
            # Part of the value, so not a note.
            b'192.0.2.9#x': b'203.0.113.5', b'"a # b"': b'203.0.113.5',
        }
        for start in (b'TURN_EXTERNAL_IP=', b'  export TURN_EXTERNAL_IP ='):
            outs = self.run_all({ascii(old): {'env': self.KEYS.encode() + start + old + b'\nFOO=bar\n'} for old in cases})
            for old, new in cases.items():
                with self.subTest(start=start, old=old):
                    out = self.ok(outs[ascii(old)])
                    self.assertEqual(out['env'].splitlines()[2:4], [start + new, b'FOO=bar'])
                    self.assertTrue(out['result']['RelayOn'])

    def test_a_note_after_a_replaced_key_stays(self):
        env = ('JWT_SECRET=replace_with_a_long_random_value_of_32_or_more # q7 change me\n'
               'TURN_HMAC_KEY="REPLACE_ME" # q7 this one too\n')
        out = self.ok(self.run_all({'one': {'env': env, 'runs': 2}})['one'])
        for line, new in zip(out['env'].splitlines(), (rb'JWT_SECRET=[A-Za-z0-9+/=]{40,} # q7 change me',
                                                       rb'TURN_HMAC_KEY=[A-Za-z0-9+/=]{40,} # q7 this one too')):
            self.assertTrue(re.fullmatch(new, line), f'not a new key with the old note: {new!r}')
        # The second run reads both keys and keeps them.
        self.assertIn('.env (unchanged)', out['text'])
        self.assert_not_shown(out, 'q7')

    # Lines the operator wrote

    def test_an_answer_that_is_already_there_stays_as_written(self):
        lines = [f'  export TURN_EXTERNAL_IP = "{self.PUBLIC}"  # office line', "TURN_REALM='203.0.113.5'",
                 'ENABLE_TURN_PROFILE= true']
        out = self.ok(self.run_all({'one': {'env': self.KEYS + '\n'.join(lines) + '\n'}})['one'])
        self.assert_kept(out)
        self.assertNotIn('TURN_EXTERNAL_IP', '\n'.join(out['said']))

    def test_a_name_in_other_letter_case_is_another_name(self):
        # Compose and the server read names letter case included.
        lines = ['turn_external_ip=192.0.2.9', 'Frontend_Url=http://old.example', 'node_env=development',
                 'wabi_turn_enabled=false', 'Wabi_Turn_Uri=turn:192.0.2.77:3478', 'setup_windows_call_relay_uri=mine']
        cases = {'relay chosen': True, 'relay not chosen': False}
        outs = self.run_all({name: {'env': self.KEYS + '\n'.join(lines) + '\n', 'enable_turn': turn, 'runs': 2}
                             for name, turn in cases.items()})
        for name, turn in cases.items():
            with self.subTest(case=name):
                out = self.ok(outs[name])
                self.assert_kept(out)
                new = env_lines(out['env'])
                self.assertEqual(new['TURN_EXTERNAL_IP'], [self.PUBLIC])
                self.assertEqual(new['NODE_ENV'], ['production'])
                self.assertEqual(new['WABI_TURN_ENABLED'], ['true' if turn else 'false'])
                self.assertEqual(new.get('WABI_TURN_URI'), [self.URI] if turn else None)

    def test_an_operators_relay_address_is_never_replaced(self):
        own = 'WABI_TURN_URI=turn:192.0.2.77:3478\n'
        script = f'WABI_TURN_URI={self.URI}\n'
        marks = f'SETUP_WINDOWS_CALL_RELAY_SWITCH=true\nSETUP_WINDOWS_CALL_RELAY_URI={self.URI}\n'
        # The relay lines, whether the relay is on after a run that chose it, and
        # the reason when it is not.
        cases = {
            'address alone': (own, False), 'switched off by this script': (
                own + 'WABI_TURN_ENABLED=false\nSETUP_WINDOWS_CALL_RELAY_SWITCH=false\n', False),
            'changed after this script switched on': (own + 'WABI_TURN_ENABLED=true\n' + marks, True),
            'both on, by hand': (own + 'WABI_TURN_ENABLED=true\n', True),
            # Two lines are not this script's, also when the last is what it wrote.
            'on two lines': (own + script + 'WABI_TURN_ENABLED=true\n' + marks, True),
            'emptied': ('WABI_TURN_URI=\nWABI_TURN_ENABLED=true\n' + marks, False),
        }
        outs = self.run_all({f'{name}, {turn}': {'env': self.KEYS + lines, 'enable_turn': turn}
                             for name, (lines, _) in cases.items() for turn in (True, False)})
        for name, (lines, on) in cases.items():
            for turn in (True, False):
                with self.subTest(case=name, relay_chosen=turn):
                    out = self.ok(outs[f'{name}, {turn}'])
                    values = env_lines(lines.encode())['WABI_TURN_URI']
                    self.assertEqual(env_lines(out['env'])['WABI_TURN_URI'], values)
                    self.assertEqual(out['result']['RelayOn'], on and (turn or name == 'both on, by hand'))
                    if turn and not on:
                        self.assertIn('Call relay: off. WABI_TURN_URI in .env is set by you but WABI_TURN_ENABLED is '
                                      'not.', out['text'])

    def test_an_address_on_two_lines_is_reported_as_it_is(self):
        # Neither line is changed, so the relay keeps the address of the last one.
        env = self.KEYS + self.OWN_RELAY + f'WABI_TURN_URI={self.URI}\n'
        out = self.ok(self.run_all({'one': {'env': env, 'public_ip': '198.51.100.4'}})['one'])
        self.assertEqual(env_lines(out['env'])['WABI_TURN_URI'], [self.URI] * 2)
        self.assertIn(f'Call relay: on at {self.URI}.', out['text'])
        self.assertIn('WABI_TURN_URI is on 2 lines in .env; this script changed none of them.', out['text'])

    def test_an_address_marked_on_two_lines_counts_as_the_operators(self):
        # This script writes one mark, so somebody changed these lines.
        env = f'{self.KEYS}{self.OWN_RELAY}SETUP_WINDOWS_CALL_RELAY_URI={self.URI}\n'
        out = self.ok(self.run_all({'one': {'env': env, 'public_ip': '198.51.100.4'}})['one'])
        self.assert_no_relay_line_changed(out)
        self.assertIn(f'Call relay: on at {self.URI}. WABI_TURN_URI in .env is set by you', out['text'])
        self.assertIn('Kept as you wrote them in .env: WABI_TURN_URI.', out['text'])

    def test_your_relay_address_is_listed_beside_a_line_that_is_not_plain(self):
        address = f'WABI_TURN_URI={self.OUTSIDE}\n'
        outs = self.run_all({
            'switch': {'env': f'{self.KEYS}{address}WABI_TURN_ENABLED=${{RELAY}}\n'},
            'secret': {'env': f'{self.KEYS}{address}WABI_TURN_SECRET=$NOPE\n'},
            'no address': {'env': f'{self.KEYS}WABI_TURN_SECRET=$NOPE\n'},
        })
        kept = {'switch': 'WABI_TURN_ENABLED, WABI_TURN_URI', 'secret': 'WABI_TURN_URI, WABI_TURN_SECRET',
                'no address': 'WABI_TURN_SECRET'}
        for name, out in outs.items():
            with self.subTest(case=name):
                self.assert_left_to_the_server(out, 'WABI_TURN_ENABLED' if name == 'switch' else 'WABI_TURN_SECRET', False)
                self.assertIn(f'Kept as you wrote them in .env: {kept[name]}.', out['text'])

    def test_a_relay_line_of_this_script_on_two_lines_is_not_removed(self):
        env = f'{self.KEYS}{self.OWN_RELAY}SETUP_WINDOWS_CALL_RELAY_URI={self.URI}\n'
        out = self.ok(self.run_all({'one': {'env': env, 'enable_turn': False}})['one'])
        self.assertEqual(env_lines(out['env'])['SETUP_WINDOWS_CALL_RELAY_URI'], [self.URI] * 2)
        self.assertIn('SETUP_WINDOWS_CALL_RELAY_URI is on 2 lines in .env; this script changed none of them.',
                      out['text'])

    def test_an_empty_relay_secret_never_stands_beside_a_relay_that_is_on(self):
        # The server refuses to start like that.
        by_hand = f'WABI_TURN_ENABLED=true\nWABI_TURN_URI={self.OUTSIDE}\n'
        for secret in ('WABI_TURN_SECRET=\n', 'WABI_TURN_SECRET=""  # none\n'):
            outs = self.run_all({'by hand': {'env': self.KEYS + secret + by_hand}, 'no switch': {'env': self.KEYS + secret},
                                 'own switch': {'env': self.KEYS + secret + self.OWN_RELAY}})
            for name, out in outs.items():
                with self.subTest(secret=secret, case=name):
                    if name == 'by hand':
                        self.assert_stopped(out, 'WABI_TURN_ENABLED is true in .env but WABI_TURN_SECRET is empty')
                        continue
                    self.ok(out)
                    self.assertEqual(env_lines(out['env'])['WABI_TURN_ENABLED'], ['false'])
                    self.assertIn(secret.encode(), out['env'])
                    self.assertIn('Call relay: off. WABI_TURN_SECRET in .env (set by you) is empty', out['text'])

    # Questions nobody answered

    def test_an_unanswered_question_keeps_a_value_it_cannot_read(self):
        line = 'TURN_EXTERNAL_IP=${HOST_IP}'
        env = f'{self.KEYS}HOST_IP={self.PUBLIC}\n{line}\nVITE_TURN_SERVER=turn.example\n'
        site = 'FRONTEND_URL: https://chat.example.org\n'
        outs = self.run_all({
            'relay on': {'env': env + self.OWN_RELAY, 'public_ip': ''},
            'relay not set': {'env': env, 'public_ip': ''},
            'relay not chosen': {'env': env + self.OWN_RELAY, 'public_ip': '', 'enable_turn': False},
            'site address': {'env': self.KEYS + site, 'no_domain_answer': True},
        })
        for name in ('relay on', 'relay not set'):
            with self.subTest(case=name):
                self.assert_left_to_the_server(outs[name], 'TURN_EXTERNAL_IP', relay_on=name == 'relay on')
        out = self.ok(outs['relay not chosen'])
        self.assertEqual(env_lines(out['env'])['WABI_TURN_ENABLED'], ['false'])
        self.assertIn(line.encode(), out['env'].splitlines())
        out = self.ok(outs['site address'])
        self.assert_kept(out)
        self.assertNotIn(b'FRONTEND_URL=', out['env'])
        self.assertIn('the address in FRONTEND_URL in .env', out['text'])

    def test_an_unanswered_address_leaves_a_relay_that_is_on(self):
        # A name works for coturn, though this script would not write one itself.
        lines = ('TURN_EXTERNAL_IP=turn.example.org\n', 'TURN_EXTERNAL_IP=192.168.1.10\n', '')
        outs = self.run_all({f'{line!r}, {answer}': {'env': self.KEYS + line + self.OWN_RELAY, 'public_ip': ip,
                                                     'enable_turn': turn}
                             for line in lines
                             for answer, ip, turn in (('no answer', '', True), ('relay not chosen', '', False),
                                                      ('answered', '127.0.0.1', True))})
        for name, out in outs.items():
            with self.subTest(case=name):
                self.ok(out)
                on = name.endswith('no answer')
                self.assertEqual(env_lines(out['env'])['WABI_TURN_ENABLED'], ['true' if on else 'false'])
                self.assertEqual(env_lines(out['env']).get('WABI_TURN_URI'), [self.URI] if on else None)
                self.assertEqual(f'the address an earlier run wrote ({self.URI})' in out['text'], on)
                if on:
                    self.assert_kept(out)

    def test_only_what_a_run_without_a_domain_wrote_follows_an_unanswered_question(self):
        # What such a run writes itself is no answer; anything else is.
        origins = 'https://tauri.localhost,tauri://localhost'
        outs = self.run_all({
            'its own values': {'no_domain_answer': True, 'env': (
                f'{self.KEYS}FRONTEND_URL=http://localhost:9\nPUBLIC_URL=http://localhost\n'
                f'ALLOWED_ORIGINS=http://localhost:9,{origins}\nTURN_REALM=192.0.2.9\n')},
            'longer list and own realm': {'no_domain_answer': True, 'env': (
                f'{self.KEYS}FRONTEND_URL=http://localhost:9\nTURN_REALM=calls.example\n'
                f'ALLOWED_ORIGINS=http://localhost:9,http://192.0.2.7,{origins}\n')},
            'a relay name of its own': {'public_ip': '', 'env': f'{self.KEYS}VITE_TURN_SERVER=calls.example\n',
                                       'files': {'frontend/.env': 'VITE_TURN_SERVER=calls.example\n'}},
            'an address without a domain': {'no_domain_answer': True, 'env': (
                f'{self.KEYS}PUBLIC_URL=http://192.0.2.10:8000\nTURN_REALM=192.0.2.9\n')},
        })
        new = env_lines(self.ok(outs['its own values'])['env'])
        self.assertEqual(new['FRONTEND_URL'], new['PUBLIC_URL'])
        self.assertNotIn(new['FRONTEND_URL'], (['http://localhost:9'], ['http://localhost']))
        self.assertEqual(new['ALLOWED_ORIGINS'], [f'{new["PUBLIC_URL"][0]},{origins}'])
        self.assertEqual(new['TURN_REALM'], [self.PUBLIC])
        new = env_lines(self.ok(outs['longer list and own realm'])['env'])
        self.assertEqual(new['TURN_REALM'], ['calls.example'])
        self.assertIn('192.0.2.7', new['ALLOWED_ORIGINS'][0])
        self.assertNotEqual(new['FRONTEND_URL'], ['http://localhost:9'])
        out = self.ok(outs['a relay name of its own'])
        self.assert_kept(out)
        self.assertEqual(env_lines(out['frontend'])['VITE_TURN_SERVER'], ['calls.example'])
        out = self.ok(outs['an address without a domain'])
        self.assert_kept(out)
        self.assertEqual(env_lines(out['env'])['FRONTEND_URL'], ['http://192.0.2.10:8000'])
        self.assertIn(':80 {', out['caddyfile'])
        self.assertIn('     http://192.0.2.10:8000', out['text'])

    def test_the_half_of_the_address_that_is_wrong_is_named(self):
        # Coturn reads "public/private" and refuses it when either is not plain.
        cases = {f'{self.PUBLIC}/192.168.001.10': '192.168.001.10', f'{self.PUBLIC}/3232235777': '3232235777',
                 f'{self.PUBLIC}/fe80::1%3': 'fe80::1%3', f'{self.PUBLIC}/a': 'a', '134744072/192.168.1.10': '134744072',
                 '203.0.113.05': '203.0.113.05', '8.8.8/192.168.001.10': '8.8.8'}
        outs = self.run_all({ip: {'env': self.KEYS, 'public_ip': ip} for ip in (*cases, f'{self.PUBLIC}/192.168.1.10')})
        for ip, wrong in cases.items():
            with self.subTest(address=ip):
                out = self.ok(outs[ip])
                self.assertEqual(env_lines(out['env'])['WABI_TURN_ENABLED'], ['false'])
                self.assertIn(f'Call relay: off. {wrong} is not written as a plain IP address', out['text'])
        self.assertIn(f'Call relay: on at {self.URI}.', self.ok(outs[f'{self.PUBLIC}/192.168.1.10'])['text'])

    def test_the_relay_is_not_switched_on_when_coturn_gets_another_address(self):
        # Coturn reads the last TURN_EXTERNAL_IP line, which this script leaves alone.
        words = 'TURN_EXTERNAL_IP is on 2 lines in .env. The last one, which coturn uses, does not have the address of'
        lines = {'old': 'TURN_EXTERNAL_IP=192.0.2.9\n', 'empty': 'TURN_EXTERNAL_IP=\n', 'same': f'TURN_EXTERNAL_IP={self.PUBLIC}\n',
                 'pair': f'TURN_EXTERNAL_IP={self.PUBLIC}/192.168.1.10\n'}
        outs = self.run_all({f'{name}, {"on" if own else "not set"}': {
            'env': f'{self.KEYS}TURN_EXTERNAL_IP={self.PUBLIC}\n{line}{own}'}
            for name, line in lines.items() for own in ('', self.OWN_RELAY)})
        for name, out in outs.items():
            with self.subTest(case=name):
                self.ok(out)
                self.assert_kept(out)
                on = name.endswith('on') or name.startswith(('same', 'pair'))
                self.assertEqual(out['result']['RelayOn'], on)
                self.assertEqual(env_lines(out['env']).get('WABI_TURN_ENABLED'), ['true'] if on else None)
                self.assertEqual(words in out['text'], name.startswith(('old', 'empty')))
        # A relay that is on keeps its address: the old one may be the right one.
        out = self.ok(self.run_all({'moved': {'public_ip': '198.51.100.4', 'env': (
            f'{self.KEYS}TURN_EXTERNAL_IP=192.0.2.9\nTURN_EXTERNAL_IP={self.PUBLIC}\n{self.OWN_RELAY}')}})['moved'])
        self.assert_no_relay_line_changed(out)
        self.assertIn(f'WABI_TURN_URI in .env still has the address an earlier run wrote ({self.URI}).', out['text'])

    def test_the_relay_is_not_switched_on_beside_a_realm_coturn_refuses(self):
        words = 'TURN_REALM in .env has a blank or another character coturn refuses'
        cases = {'over two lines': ('TURN_REALM="calls.example\nmore"\n', False), 'kept': ('TURN_REALM="our calls"\n', True),
                 'last of two': ("TURN_REALM=calls.example\nTURN_REALM='a\\b'\n", False)}
        fine = {'empty last': ('TURN_REALM=calls.example\nTURN_REALM=\n', False), 'plain': ('TURN_REALM=calls.example\n', True),
                'replaced': ('TURN_REALM="our calls"\n', False)}
        outs = self.run_all({f'{name}, {"on" if own else "not set"}': {'env': self.KEYS + line + own, 'no_domain_answer': unanswered}
                             for name, (line, unanswered) in {**cases, **fine}.items() for own in ('', self.OWN_RELAY)})
        for name, out in outs.items():
            with self.subTest(case=name):
                self.ok(out)
                bad = name.rpartition(', ')[0] in cases
                self.assertEqual(out['result']['RelayOn'], name.endswith('on') or not bad)
                self.assertEqual(words in out['text'], bad)
                if name.endswith('on'):
                    self.assert_no_relay_line_changed(out)

    def test_a_private_address_is_said_to_be_private(self):
        ip = '192.168.1.10'
        outs = self.run_all({'private': {'env': self.KEYS, 'public_ip': ip}, 'loopback': {'env': self.KEYS, 'public_ip': '127.0.0.1'}})
        for name, out in outs.items():
            with self.subTest(case=name):
                self.assertFalse(self.ok(out)['result']['RelayOn'])
                self.assertEqual(f'Call relay: off. {ip} is a private address, so only devices on this network could '
                                 'reach the relay.' in out['text'], name == 'private')
                self.assertEqual('Call relay: off. 127.0.0.1 is not an address other devices can reach.' in out['text'],
                                 name == 'loopback')

    def test_the_realm_stays_beside_an_address_that_cannot_be_read(self):
        # Nobody gave an address, so there is none to put in its place.
        for line in ('TURN_EXTERNAL_IP=${HOST_IP}', f'TURN_EXTERNAL_IP="{self.PUBLIC}\\n"'):
            with self.subTest(line=line):
                env = f'{self.KEYS}{line}\nTURN_REALM={self.PUBLIC}\n'
                out = self.ok(self.run_all({'one': {'env': env, 'public_ip': ''}})['one'])
                self.assert_kept(out)
                self.assertEqual(env_lines(out['env'])['TURN_REALM'], [self.PUBLIC])

    # Where the server answers

    def test_every_address_is_the_one_compose_publishes(self):
        # docker-compose.yml decides: one port, 3001 unless WABI_PORT_OUT is set.
        compose = (ROOT / 'docker-compose.yml').read_text()
        default = re.findall(r'"\$\{WABI_PORT_OUT:-(\d+)\}:3000"', compose)
        self.assertEqual(len(default), 1, 'the published port of the server is not where this test looks')
        ports = {'': f'localhost:{default[0]}', 'WABI_PORT_OUT=\n': f'localhost:{default[0]}',
                 'WABI_PORT_OUT=8081\n': 'localhost:8081', 'export WABI_PORT_OUT = "8081" # mine\n': 'localhost:8081',
                 'WABI_PORT_OUT=127.0.0.1:8081\n': 'localhost:8081', 'WABI_PORT_OUT=0.0.0.0:8081\n': 'localhost:8081',
                 'WABI_PORT_OUT=[::1]:8081\n': 'localhost:8081', 'WABI_PORT_OUT=:8081\n': 'localhost:8081',
                 'WABI_PORT_OUT=192.0.2.10:8081\n': '192.0.2.10:8081',
                 'WABI_PORT_OUT=[2001:db8::7]:8081\n': '[2001:db8::7]:8081'}
        cases = {f'{line!r}, {domain or "no domain"}': {'env': self.KEYS + line, 'domain': domain}
                 for line in ports for domain in ('', 'chat.example.org')}
        for (name, out), (case, address) in zip(self.run_all(cases).items(),
                                                [(c, a) for a in ports.values() for c in ('', 'chat.example.org')]):
            with self.subTest(case=name):
                self.ok(out)
                url = f'https://{case}' if case else f'http://{address}'
                new = env_lines(out['env'])
                self.assertEqual((new['FRONTEND_URL'], new['PUBLIC_URL']), ([url], [url]))
                self.assertTrue(new['ALLOWED_ORIGINS'][0].startswith(f'{url},'))
                self.assertIn(f'  2. Open the server:\n     {url}\n', out['text'])
                # Everything goes to the server; only the media gateway has a port of its own.
                sites = re.findall(r'^(\S+) \{\n((?:    .*\n)*)\}', out['caddyfile'], re.M)
                self.assertEqual(sites, [(case or ':80', f'    reverse_proxy {address}\n')] +
                                 ([(f'gateway.{case}', '    reverse_proxy localhost:8095\n')] if case else []))
                self.assertNotIn('WABI_PORT_OUT', '\n'.join(out['said']))

    def test_a_port_this_script_cannot_read_is_named(self):
        for line in ('WABI_PORT_OUT=${PORT}', 'WABI_PORT_OUT=3001-3005', 'WABI_PORT_OUT: 8081'):
            with self.subTest(line=line):
                out = self.ok(self.run_all({'one': {'env': f'{self.KEYS}PORT=8081\n{line}\n'}})['one'])
                self.assert_kept(out)
                self.assertIn('This script cannot tell which port WABI_PORT_OUT in .env gives the server, so it used '
                              '3001.', out['text'])

    # What this script wrote as the Caddyfile while it still sent requests to two
    # ports nothing listens on.
    OLD_PROXY = ('    @backend {\n        path /socket.io/* /api/* /uploads/* /health /health/*\n    }\n'
                 '    reverse_proxy @backend localhost:8080\n    reverse_proxy localhost:3000\n')
    OLD_WITH_DOMAIN = ('chat.example.org {\n' + OLD_PROXY + '}\n\n'
                       'gateway.chat.example.org {\n    reverse_proxy localhost:8095\n}\n')
    OLD_WITHOUT_DOMAIN = (':80 {\n' + OLD_PROXY + '}\n\n# Optional gateway host template:\n'
                          '# gateway.example.com {\n#     reverse_proxy localhost:8095\n# }\n')

    def test_an_old_caddyfile_of_this_script_is_repaired_even_without_an_answer(self):
        site = {'no_domain_answer': True, 'env': f'{self.KEYS}FRONTEND_URL=https://chat.example.org\n'}
        local = {'no_domain_answer': True, 'env': f'{self.KEYS}FRONTEND_URL=http://localhost:3000\n'}
        for bom in ('', '\ufeff'):
            outs = self.run_all({
                'domain': {**site, 'files': {'Caddyfile': bom + self.OLD_WITH_DOMAIN}},
                'no domain': {**local, 'files': {'Caddyfile': bom + self.OLD_WITHOUT_DOMAIN.replace('\n', '\r\n')}},
                'another domain': {**site, 'files': {'Caddyfile': self.OLD_WITHOUT_DOMAIN}},
                'changed by the operator': {**site, 'files': {'Caddyfile': self.OLD_WITH_DOMAIN + '# mine\n'}},
            })
            for name, out in outs.items():
                with self.subTest(case=name, bom=bool(bom)):
                    self.ok(out)
                    repaired = name in ('domain', 'no domain')
                    self.assertEqual('localhost:3000' in out['caddyfile'], not repaired)
                    self.assertEqual(len(out['caddyfile_copies']), int(repaired))
                    self.assertEqual('the Caddyfile' in out['text'], not repaired)
            self.assertEqual(env_lines(outs['no domain']['env'])['FRONTEND_URL'], ['http://localhost:3001'])

    # The relay key of an operator's own relay

    OUTSIDE = 'turn:relay.example:3478'

    def one_key(self, key: str, rest: str) -> str:
        return f'JWT_SECRET={FAKE_JWT_SECRET}\nTURN_HMAC_KEY={key}\n{rest}'

    def test_the_key_of_a_relay_set_by_hand_is_not_replaced(self):
        # The server accepts such a key, and so may a relay on another machine.
        refused = 'TURN_HMAC_KEY in .env has a character the bundled relay refuses.'
        keys = {'q7#word-for-our-own-relay-2024': refused, '"q7 words for our own relay"': refused,
                'q7-caf\u00e9-for-our-own-relay': refused, "'q7$word\"for-our-own-relay'": refused,
                '<q7-for-our-own-relay-2024': "TURN_HMAC_KEY in .env starts with '<', like a placeholder."}
        by_hand = f'WABI_TURN_ENABLED=true\nWABI_TURN_URI={self.OUTSIDE}\n'
        own_switch = self.OWN_RELAY.replace(f'WABI_TURN_URI={self.URI}', f'WABI_TURN_URI={self.OUTSIDE}')
        rests = {'switch by hand': by_hand, 'own switch, address by hand': own_switch,
                 'switch not plain': by_hand.replace('=true', '=${RELAY}')}
        cases = {f'{ascii(key)}, {name}, relay {"chosen" if turn else "not chosen"}':
                 (words, turn, name, {'env': self.one_key(key, rest), 'enable_turn': turn})
                 for key, words in keys.items() for name, rest in rests.items() for turn in (True, False)}
        outs = self.run_all({name: case for name, (*_, case) in cases.items()})
        for case, (words, turn, name, _) in cases.items():
            with self.subTest(case=case):
                out = self.ok(outs[case])
                self.assertNotIn('Made a new TURN_HMAC_KEY', out['text'])
                self.assertIn(words, out['text'])
                self.assert_not_shown(out, 'q7')
                if name == 'own switch, address by hand':
                    # This script's own marks may go, and the operator's "no"
                    # switches its own switch off.
                    self.assertTrue(out['env'].splitlines()[1] == out['old'].splitlines()[1], 'the key changed')
                    self.assertEqual(env_lines(out['env'])['WABI_TURN_URI'], [self.OUTSIDE])
                    self.assertEqual(env_lines(out['env'])['WABI_TURN_ENABLED'], ['true' if turn else 'false'])
                else:
                    self.assert_kept(out)
                    self.assert_no_relay_line_changed(out)
                    self.assertEqual(out['result']['RelayOn'], name != 'switch not plain')

    def test_a_relay_key_no_relay_should_have_is_still_replaced(self):
        # Nothing there for an own relay to share, or a value everybody knows;
        # and beside this script's own relay, a key coturn does not start with.
        by_hand = f'WABI_TURN_ENABLED=true\nWABI_TURN_URI={self.OUTSIDE}\n'
        cases = {'empty, by hand': ('', by_hand), 'example, by hand': ('REPLACE_ME_openssl_rand_base64_32', by_hand),
                 'refused, own relay': ('q7#word', self.OWN_RELAY),
                 'refused, no switch': ('q7#word', ''),
                 'refused, off by hand': ('q7#word', 'WABI_TURN_ENABLED=false\n'),
                 'empty, address by hand': ('', by_hand.replace('=true', '=false')),
                 'example, address by hand': ('REPLACE_ME_openssl_rand_base64_32', by_hand.replace('=true', '=false'))}
        outs = self.run_all({name: {'env': self.one_key(*case)} for name, case in cases.items()})
        for name, out in outs.items():
            with self.subTest(case=name):
                self.ok(out)
                self.assertIn('Made a new TURN_HMAC_KEY', out['text'])
                self.assertFalse(out['env'].splitlines()[1] == out['old'].splitlines()[1], 'the key did not change')
                self.assertRegex(out['env'].splitlines()[1], rb'^TURN_HMAC_KEY=[A-Za-z0-9+/=]{40,}$')
                self.assertEqual(len(out['copies']), 1)
                self.assert_not_shown(out, 'q7', 'REPLACE_ME')
                self.assertEqual(out['result']['RelayOn'], 'off by hand' not in name and 'address by hand' not in name)

    def test_the_key_of_a_relay_elsewhere_is_kept_while_the_relay_is_off(self):
        # The operator's address says whose key it is, not the switch.
        own_switch = self.OWN_RELAY.replace(f'WABI_TURN_URI={self.URI}', f'WABI_TURN_URI={self.OUTSIDE}')
        address = f'WABI_TURN_URI={self.OUTSIDE}\n'
        rests = {'own switch, declined twice': (own_switch, False, 2), 'own switch, chosen after it': (
                     own_switch.replace('=true', '=false'), True, 1),
                 'off by hand': (f'WABI_TURN_ENABLED=false\n{address}', True, 1), 'no switch': (address, True, 1),
                 'address not plain': ('WABI_TURN_ENABLED=false\nWABI_TURN_URI=${RELAY_URI}\n', False, 1)}
        outs = self.run_all({f'{key}, {name}': {'env': self.one_key(key, rest), 'enable_turn': turn, 'runs': runs}
                             for key in ('q7#word-for-our-own-relay-2024', '<q7-for-our-own-relay-2024')
                             for name, (rest, turn, runs) in rests.items()})
        for name, out in outs.items():
            with self.subTest(case=name):
                self.ok(out)
                self.assertTrue(out['env'].splitlines()[1] == out['old'].splitlines()[1], 'the key changed')
                self.assertNotIn('Made a new TURN_HMAC_KEY', out['text'])
                self.assertIn('This script left it as it is, because you set the relay in .env yourself.', out['text'])
                self.assertFalse(out['result']['RelayOn'])
                self.assert_not_shown(out, 'q7')

    def test_a_new_relay_key_is_named_beside_a_relay_set_by_hand(self):
        by_hand = f'WABI_TURN_ENABLED=true\nWABI_TURN_URI={self.OUTSIDE}\n'
        named = ('This script made a new TURN_HMAC_KEY. If your relay runs on another machine and uses that key, '
                 'give it the new one.')
        own_switch = self.OWN_RELAY.replace(f'WABI_TURN_URI={self.URI}', f'WABI_TURN_URI={self.OUTSIDE}')
        outs = self.run_all({
            'no key': {'env': f'JWT_SECRET={FAKE_JWT_SECRET}\n{by_hand}'},
            'example key': {'env': self.one_key('REPLACE_ME_openssl_rand_base64_32', by_hand)},
            'example key, own switch': {'env': self.one_key('REPLACE_ME_openssl_rand_base64_32', own_switch)},
            'no key, switch not plain': {'env': self.one_key('', by_hand.replace('=true', '=${RELAY}'))},
            'a good key': {'env': self.KEYS + by_hand},
            'own relay': {'env': self.one_key('', self.OWN_RELAY)},
        })
        for name, out in outs.items():
            with self.subTest(case=name):
                self.ok(out)
                self.assertEqual(named in out['text'], name not in ('a good key', 'own relay'))
                self.assertEqual('this script left the relay lines as they were.' in out['text'], name == 'a good key')
                self.assertNotIn('this script changed no relay line in .env.', out['text'])

    def test_a_relay_elsewhere_with_its_own_secret_stays_on(self):
        # The script switched the relay on; the operator then changed the address.
        secret = 'WABI_TURN_SECRET=q7-secret-of-another-relay\n'
        lines = self.OWN_RELAY.replace(f'WABI_TURN_URI={self.URI}', f'WABI_TURN_URI={self.OUTSIDE}')
        env = f'{self.KEYS}TURN_EXTERNAL_IP={self.PUBLIC}\n{secret}{lines}'
        outs = self.run_all({
            'same address': {'env': env}, 'no answer': {'env': env, 'public_ip': ''},
            'new address': {'env': env, 'public_ip': '198.51.100.4'}, 'twice': {'env': env, 'runs': 2},
        })
        warning = ('WABI_TURN_SECRET in .env differs from TURN_HMAC_KEY. If WABI_TURN_URI is this machine\'s bundled relay, '
                   'calls through it will fail; if it is another relay, this is expected.')
        for name, out in outs.items():
            with self.subTest(case=name):
                self.ok(out)
                new = env_lines(out['env'])
                self.assertEqual(new['WABI_TURN_ENABLED'], ['true'])
                self.assertEqual(new['WABI_TURN_URI'], [self.OUTSIDE])
                self.assertEqual(new['SETUP_WINDOWS_CALL_RELAY_SWITCH'], ['true'])
                self.assertTrue(secret.encode() in out['env'], 'the secret line changed')
                self.assertTrue(out['result']['RelayOn'])
                self.assertIn(f'Call relay: on at {self.OUTSIDE}. WABI_TURN_URI in .env is set by you', out['text'])
                self.assertIn(warning, out['text'])
                self.assertNotIn('to this PC', out['text'])
                self.assert_not_shown(out, 'q7')

    def test_a_relay_set_by_hand_with_another_secret_is_warned_about(self):
        by_hand = f'WABI_TURN_ENABLED=true\nWABI_TURN_URI={self.OUTSIDE}\n'
        outs = self.run_all({
            'another secret': {'env': f'{self.KEYS}WABI_TURN_SECRET=q7-secret-of-another-relay\n{by_hand}'},
            'same secret': {'env': f'{self.KEYS}WABI_TURN_SECRET={FAKE_RELAY_KEY}\n{by_hand}'},
            'no secret': {'env': self.KEYS + by_hand},
        })
        for name, out in outs.items():
            with self.subTest(case=name):
                self.assert_kept(self.ok(out))
                self.assertTrue(out['result']['RelayOn'])
                self.assertEqual('WABI_TURN_SECRET in .env differs from TURN_HMAC_KEY. If WABI_TURN_URI is' in out['text'],
                                 name == 'another secret')
                self.assert_not_shown(out, 'q7', FAKE_RELAY_KEY)

    def test_only_a_relay_that_is_on_at_your_address_may_have_its_own_secret(self):
        secret = 'WABI_TURN_SECRET=q7-secret-of-another-relay\n'
        taken_over = self.OWN_RELAY.replace(f'WABI_TURN_URI={self.URI}', f'WABI_TURN_URI={self.OUTSIDE}')
        outs = self.run_all({
            'own address': {'env': self.KEYS + secret + self.OWN_RELAY},
            'empty secret': {'env': f'{self.KEYS}WABI_TURN_SECRET=\n{taken_over}'},
            'empty address': {'env': self.KEYS + secret + taken_over.replace(self.OUTSIDE, '')},
            'off by this script': {'env': self.KEYS + secret + taken_over.replace('=true', '=false')},
            'relay not chosen': {'env': self.KEYS + secret + taken_over, 'enable_turn': False},
        })
        delete = 'Delete WABI_TURN_SECRET and run this script again.'
        for name, out in outs.items():
            with self.subTest(case=name):
                self.ok(out)
                self.assertEqual(env_lines(out['env'])['WABI_TURN_ENABLED'], ['false'])
                self.assertFalse(out['result']['RelayOn'])
                self.assertEqual(delete in out['text'], name in ('own address', 'empty address'))
                self.assertEqual('If that address is right, set WABI_TURN_ENABLED=true in .env yourself' in out['text'],
                                 name == 'off by this script')
                self.assert_not_shown(out, 'q7')


@unittest.skipUnless(HAVE_PWSH, 'pwsh not installed')
class WindowsFailedWriteTest(unittest.TestCase):
    """A run that cannot write one of its files leaves all of them as they were.

    The failures are real: a folder where a file belongs, and a limit on the
    size of a file, which stops a write halfway as a full disk does. What these
    cannot prove: how Windows reports a file another program has open.
    """
    PUBLIC = '203.0.113.5'
    # The server accepts this public example, so replacing it signs everyone out.
    ENV = (f'JWT_SECRET=replace_with_a_long_random_value_of_32_or_more\nTURN_HMAC_KEY={FAKE_RELAY_KEY}\n'
           f'WABIDB_ROOT_KEY={FAKE_ROOT_KEY}\n')
    FRONTEND = 'VITE_TURN_SERVER=192.0.2.1\n'
    CADDYFILE = 'old.example {\n    reverse_proxy localhost:1\n}\n'
    ALL_SIGN_IN = 'JWT_SECRET in .env was a public example value. Made a new one; everyone signs in again.'

    def setUp(self):
        if PWSH_ERROR:
            self.fail(PWSH_ERROR)

    def run_failing(self, folder: str = '', file_limit: int = 0, env: str = ENV) -> dict:
        """One run on a server with data. folder: this file's place is taken by a folder."""
        old = {'.env': env, 'frontend/.env': self.FRONTEND, 'Caddyfile': self.CADDYFILE}
        old.pop(folder, None)
        with tempfile.TemporaryDirectory(prefix='wabi-win-failed-') as tmp:
            root = make_root(pathlib.Path(tmp), None, {**SEGMENT, **old})
            if folder:
                (root / folder).mkdir()
            out = run_in_root(pathlib.Path(tmp), root, self.PUBLIC, True, file_limit=file_limit)
            self.assertNotEqual(out['code'], 0, 'the script did not stop')
            self.assertIsNone(out['json'], 'the script returned a result')
            for name, text in old.items():
                self.assertTrue((root / name).read_bytes() == text.encode(), f'{name} is not as it was')
            self.assertEqual([name for name in out['files'] if '.bak-' in name], [])
        # PowerShell breaks long error lines, so compare the words only.
        out['error'] = one_line(out['stderr'])
        self.assertIn('No file was changed', out['error'])
        for text in (out['stdout'], out['error']):
            self.assertFalse(FAKE_ROOT_KEY in text or FAKE_RELAY_KEY in text, 'the output holds a secret value')
        return out

    def test_a_file_that_cannot_be_opened_stops_the_run_with_nothing_changed(self):
        for name in ('Caddyfile', 'frontend/.env'):
            with self.subTest(name=name):
                out = self.run_failing(folder=name)
                self.assertIn(f'Could not write {name}', out['error'])
                self.assertNotIn('signs in again', out['stdout'])

    def test_a_disk_that_fills_up_leaves_the_old_files(self):
        # The copies and the two small files fit; the new .env does not.
        out = self.run_failing(file_limit=1500)
        self.assertIn('Could not write .env', out['error'])
        # Said before the first write, so also when the write then fails.
        self.assertIn(self.ALL_SIGN_IN, out['stdout'])

    def test_a_first_run_that_fails_leaves_no_new_file(self):
        # A half-written .env would look like an install the next run must keep.
        for folder, file_limit in (('Caddyfile', 0), ('', 600), ('', 1500)):
            with self.subTest(folder=folder, file_limit=file_limit):
                with tempfile.TemporaryDirectory(prefix='wabi-win-failed-') as tmp:
                    root = make_root(pathlib.Path(tmp), None)
                    if folder:
                        (root / folder).mkdir()
                    out = run_in_root(pathlib.Path(tmp), root, self.PUBLIC, True, file_limit=file_limit)
                    self.assertNotEqual(out['code'], 0, 'the script did not stop')
                    self.assertIn('No file was changed', one_line(out['stderr']))
                    self.assertEqual([name for name in out['files'] if not name.endswith('/')], [])

    def test_a_copy_that_does_not_fit_is_not_left_half_written(self):
        out = self.run_failing(file_limit=1500, env=self.ENV + f'# {"x" * 2000}\n')
        self.assertIn('Could not save a copy of .env', out['error'])
        self.assertNotIn('signs in again', out['stdout'])

    def test_an_old_text_that_cannot_be_put_back_is_named_and_its_copy_stays(self):
        # A stand-in for a disk that also refuses the old text.
        put_back = 'Write-WabiOpenFile $file.Stream $file.Old'
        script = WINDOWS.read_text()
        self.assertEqual(script.count(put_back), 1)
        with tempfile.TemporaryDirectory(prefix='wabi-win-failed-') as tmp:
            broken = pathlib.Path(tmp) / 'setup-forWindows.ps1'
            broken.write_text(script.replace(put_back, "throw 'no room'"))
            root = make_root(pathlib.Path(tmp), self.ENV, SEGMENT)
            out = run_in_root(pathlib.Path(tmp), root, self.PUBLIC, True, script=broken, file_limit=1500)
            self.assertNotEqual(out['code'], 0, 'the script did not stop')
            copies = list(root.glob('.env.bak-*'))
            self.assertEqual(len(copies), 1)
            self.assertTrue(copies[0].read_bytes() == self.ENV.encode(), 'the copy is not the old .env')
            error = one_line(out['stderr'])
            self.assertIn(f'The old text of .env is in {copies[0].name}: put it back from there before you start', error)
            self.assertNotIn('No file was changed', error)

    def run_with_delete(self, instead: str) -> tuple[dict, list[str], str]:
        """A failing run on a read-only .env, with other code where the script deletes a file."""
        delete = '    [System.IO.File]::Delete($Path)\n'
        script = WINDOWS.read_text()
        self.assertEqual(script.count(delete), 1)
        with tempfile.TemporaryDirectory(prefix='wabi-win-failed-') as tmp:
            changed = pathlib.Path(tmp) / 'setup-forWindows.ps1'
            changed.write_text(script.replace(delete, f'    {instead}\n{delete}'))
            root = make_root(pathlib.Path(tmp), self.ENV, SEGMENT)
            (root / 'Caddyfile').mkdir()
            (root / '.env').chmod(0o444)
            out = run_in_root(pathlib.Path(tmp), root, self.PUBLIC, True, script=changed)
            self.assertNotEqual(out['code'], 0, 'the script did not stop')
            self.assertTrue((root / '.env').read_bytes() == self.ENV.encode(), '.env is not as it was')
            self.assertEqual((root / '.env').stat().st_mode & 0o777, 0o444)
            copies = [copy.name for copy in root.glob('.env.bak-*')]
        error = one_line(out['stderr'])
        self.assertIn('Could not write Caddyfile', error)
        self.assertIn('No file was changed', error)
        for text in (out['stdout'], error):
            self.assertFalse(FAKE_ROOT_KEY in text or FAKE_RELAY_KEY in text, 'the output holds a secret value')
        return out, copies, error

    def test_the_copy_of_a_read_only_env_does_not_stay_behind(self):
        # A stand-in for Windows, which does not delete a read-only file.
        _, copies, error = self.run_with_delete(
            "if ([System.IO.File]::GetAttributes($Path) -band [System.IO.FileAttributes]::ReadOnly) { throw 'denied' }")
        self.assertEqual(copies, [])
        self.assertNotIn('could not delete', error)

    def test_a_copy_that_cannot_be_deleted_is_named(self):
        _, copies, error = self.run_with_delete("throw 'denied'")
        self.assertEqual(len(copies), 1)
        self.assertIn(f'It made these and could not delete them: frontend/.env, {copies[0]}. Delete them yourself; a '
                      'copy of .env holds your secrets.', error)

    def test_a_linked_env_stays_a_link_and_keeps_its_permissions(self):
        with tempfile.TemporaryDirectory(prefix='wabi-win-link-') as tmp:
            root = make_root(pathlib.Path(tmp), None)
            real = pathlib.Path(tmp) / 'kept-elsewhere.env'
            real.write_text('FOO=bar\n')
            real.chmod(0o600)
            (root / '.env').symlink_to(real)
            out = run_in_root(pathlib.Path(tmp), root, self.PUBLIC, True)
            self.assertEqual(out['code'], 0, out['stderr'][-2000:])
            self.assertTrue((root / '.env').is_symlink(), '.env is no longer a link')
            self.assertEqual(real.stat().st_mode & 0o777, 0o600)
            self.assertEqual(env_lines(real.read_bytes())['TURN_EXTERNAL_IP'], [self.PUBLIC])
            copies = list(root.glob('.env.bak-*'))
            self.assertEqual([copy.read_text() for copy in copies], ['FOO=bar\n'])
            self.assertEqual([copy.stat().st_mode & 0o777 for copy in copies], [0o600])


@unittest.skipUnless(HAVE_PWSH, 'pwsh not installed')
class WindowsUnansweredQuestionsTest(unittest.TestCase):
    """The whole script: a question nobody answered changes nothing in .env.

    What these cannot prove: how the prompts look in a Windows console, or the
    look-up of the public address, which always fails here.
    """
    DOMAIN = 'chat.example.org'
    PUBLIC = '203.0.113.5'
    NAMES = ('.env', 'frontend/.env', 'Caddyfile')

    def setUp(self):
        if PWSH_ERROR:
            self.fail(PWSH_ERROR)
        tmp = tempfile.TemporaryDirectory(prefix='wabi-win-whole-')
        self.addCleanup(tmp.cleanup)
        self.root = make_root(pathlib.Path(tmp.name), None)

    def run_ok(self, *args: str, answers: str | None = None) -> str:
        done = run_whole_script(self.root, *args, answers=answers)
        self.assertEqual(done.returncode, 0, done.stderr[-2000:])
        return done.stdout

    def set_up(self) -> dict[str, bytes]:
        """A server at a domain with its relay on, and the operator's own changes."""
        self.run_ok('-Domain', self.DOMAIN, '-PublicIp', self.PUBLIC)
        env = (self.root / '.env').read_bytes()
        env = env.replace(b'ALLOWED_ORIGINS=', b'ALLOWED_ORIGINS=http://192.0.2.7:3001,')
        env = env.replace(f'TURN_REALM={self.DOMAIN}'.encode(), b'TURN_REALM=calls.example.org')
        env = env.replace(f'VITE_TURN_SERVER={self.PUBLIC}'.encode(), b'VITE_TURN_SERVER=turn.example.org')
        (self.root / '.env').write_bytes(env)
        with (self.root / 'Caddyfile').open('a') as caddyfile:
            caddyfile.write('# my own line\n')
        return self.files()

    def files(self) -> dict[str, bytes]:
        return {name: (self.root / name).read_bytes() for name in self.NAMES}

    def value(self, name: str) -> str:
        values = env_lines((self.root / '.env').read_bytes())[name]
        self.assertEqual(len(values), 1, name)
        return values[0]

    def assert_same(self, old: dict[str, bytes]):
        for name, content in self.files().items():
            self.assertTrue(content == old[name], f'{name} changed')
        self.assertEqual(list(self.root.rglob('*.bak-*')), [])

    def test_a_run_that_is_told_nothing_changes_nothing(self):
        old = self.set_up()
        said = self.run_ok()
        self.assert_same(old)
        self.assertIn(f'Call relay: on at turn:{self.PUBLIC}:3478', said)
        self.assertIn(f'     https://{self.DOMAIN}\n', said)
        self.assertIn('No domain was given, so this script left these as they are: FRONTEND_URL, PUBLIC_URL, '
                      'ALLOWED_ORIGINS, TURN_REALM, the Caddyfile. To change them, run it again with '
                      '-Domain <your domain>, or with -Domain no for http://localhost:', said)
        self.assertIn(f'No public address was given or found, so TURN_EXTERNAL_IP in .env stays {self.PUBLIC}.', said)

    def test_enter_at_the_questions_keeps_what_is_there(self):
        old = self.set_up()
        # Domain, public address, relay, Giphy key.
        said = self.run_ok(answers='\n\n\n\n')
        self.assert_same(old)
        self.assertIn('Enter keeps', said)
        said = self.run_ok(answers='not a domain\n\n\n\n')
        self.assert_same(old)
        self.assertIn("'not a domain' does not look like a valid domain, so it was not used.", said)

    def test_an_answer_is_still_followed(self):
        old = self.set_up()
        self.run_ok('-PublicIp', '198.51.100.4')
        self.assertEqual(self.value('TURN_EXTERNAL_IP'), '198.51.100.4')
        self.assertEqual(self.value('WABI_TURN_URI'), 'turn:198.51.100.4:3478')
        self.assertEqual(self.value('FRONTEND_URL'), f'https://{self.DOMAIN}')
        self.assertTrue(self.files()['Caddyfile'] == old['Caddyfile'], 'the Caddyfile changed')
        for args, answers in ((('-Domain', 'no'), None), ((), 'no\n\n\n\n')):
            with self.subTest(args=args):
                (self.root / '.env').write_bytes(old['.env'])
                (self.root / 'Caddyfile').write_bytes(old['Caddyfile'])
                self.run_ok(*args, answers=answers)
                self.assertTrue(self.value('FRONTEND_URL').startswith('http://localhost:'))
                self.assertEqual(self.value('TURN_EXTERNAL_IP'), self.PUBLIC)
                self.assertEqual(self.value('WABI_TURN_ENABLED'), 'true')
                self.assertIn(b':80 {', self.files()['Caddyfile'])
        self.run_ok('-Domain', 'new.example.org')
        self.assertEqual(self.value('PUBLIC_URL'), 'https://new.example.org')
        self.assertEqual(self.value('TURN_REALM'), 'new.example.org')
        self.assertIn(b'new.example.org {', self.files()['Caddyfile'])

    def test_a_first_run_without_answers_falls_back(self):
        for answers in (None, '\n\n\n\n'):
            with self.subTest(answers=answers):
                said = self.run_ok(answers=answers)
                self.assertTrue(self.value('FRONTEND_URL').startswith('http://localhost:'))
                self.assertEqual(self.value('TURN_EXTERNAL_IP'), '127.0.0.1')
                self.assertEqual(self.value('WABI_TURN_ENABLED'), 'false')
                self.assertNotIn('No domain was given', said)
                self.assertNotIn('No public address was given', said)
                for name in self.NAMES:
                    (self.root / name).unlink()

    def test_a_missing_line_is_added_for_the_domain_that_is_there(self):
        (self.root / '.env').write_text(f'FRONTEND_URL=https://{self.DOMAIN}/ # mine\n')
        self.run_ok('-PublicIp', self.PUBLIC)
        self.assertTrue((self.root / '.env').read_text().startswith(f'FRONTEND_URL=https://{self.DOMAIN}/ # mine\n'))
        self.assertEqual(self.value('PUBLIC_URL'), f'https://{self.DOMAIN}')
        self.assertEqual(self.value('TURN_REALM'), self.DOMAIN)
        self.assertIn(f'{self.DOMAIN} {{\n'.encode(), self.files()['Caddyfile'])


if __name__ == '__main__':
    unittest.main()
