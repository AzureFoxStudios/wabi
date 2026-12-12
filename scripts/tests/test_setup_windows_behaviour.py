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


def run_in_root(tmp_path: pathlib.Path, root: pathlib.Path, public_ip: str, enable_turn: bool,
                giphy: str = '', script: pathlib.Path | None = None, relative_root: bool = False) -> dict:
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
        for secret in secrets:
            if secret:
                self.assertFalse(secret in text, 'the output holds a secret value')

    def test_rerun_keeps_unowned_lines_and_saves_one_copy(self):
        old = '\n'.join(self.UNOWNED + ['FRONTEND_URL=http://localhost:3000']) + '\n'
        root = make_root(self.tmp, old)
        out = self.run_ok(root, self.PUBLIC)
        lines = self.lines(out['env'])
        for line in self.UNOWNED:
            self.assertEqual(lines.count(line), 1, f'{line.split("=")[0]!r} line is not kept as written')
        kept = [l for l in lines if l in self.UNOWNED]
        self.assertEqual(kept, self.UNOWNED, 'kept lines changed order')
        self.assertTrue(lines[:len(self.UNOWNED)] == self.UNOWNED, 'kept lines moved')
        self.assertEqual(env_lines(out['env'])['FRONTEND_URL'], ['http://localhost:3000'])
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
        self.assert_no_secret(stdout + out['stderr'],
                              self.SECRETS + values['JWT_SECRET'] + values['TURN_HMAC_KEY'])

        # Same answers again. JWT_SECRET and TURN_HMAC_KEY are still new on
        # every run in this commit, so the file differs and one more copy is made.
        again = self.run_ok(root, self.PUBLIC)
        self.assertEqual(len(self.copies(root, '.env')), 2)
        before, after = self.lines(out['env']), self.lines(again['env'])
        self.assertEqual(len(before), len(after), 'the rerun added or removed lines')
        changed = {b.split('=', 1)[0] for b, a in zip(before, after) if b != a}
        self.assertTrue(changed <= {'JWT_SECRET', 'TURN_HMAC_KEY'}, sorted(changed))
        values = env_lines(again['env'])
        self.assert_no_secret(again['stdout'] + again['stderr'],
                              self.SECRETS + values['JWT_SECRET'] + values['TURN_HMAC_KEY'])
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


if __name__ == '__main__':
    unittest.main()
