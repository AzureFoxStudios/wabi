"""The call relay's address stays out of the app files (question P3).

Every VITE_ value is compiled into files anyone can download, so the set-up
scripts no longer write the relay's address there. The Windows runs need
PowerShell 7 (see test_setup_windows_behaviour.py). What this cannot prove: that
a real compose, cargo or desktop build holds no address, or that a call connects.
"""

from __future__ import annotations

import pathlib
import re
import subprocess
import tempfile
import unittest

import test_setup_windows_behaviour as windows
from front_door_files import ROOT
from test_launch_proxy_switch import READY, Install

NAMES = ('VITE_TURN_SERVER', 'VITE_TURN_PORT', 'VITE_USE_TURNS')


def read(name: str) -> str:
    return (ROOT / name).read_text()


class LaunchShRelayAddressTest(Install):
    def test_a_new_set_up_writes_no_relay_address(self):
        root = self.install(env_text=None, frontend=None)
        code, output, _ = self.run_script(root)
        self.assertEqual(code, 0, output)
        frontend = (root / 'frontend' / '.env').read_text()
        for name in NAMES:
            self.assertNotIn(name, frontend)
        for name in ('VITE_SOCKET_URL', 'VITE_GIPHY_API_KEY', 'VITE_VIDEO_COMPRESSION_CLIENT_METRICS'):
            self.assertRegex(frontend, f'(?m)^{name}=')
        self.assertRegex((root / '.env').read_text(), '(?m)^TURN_EXTERNAL_IP=.')
        self.assertNotIn('WARNING: frontend/.env', output)

    def test_an_address_that_is_there_is_named_and_left(self):
        text = 'VITE_TURN_SERVER=203.0.113.7\nVITE_TURN_PORT=3478\n'
        root = self.install(READY, frontend=text)
        code, output, _ = self.run_script(root)
        self.assertEqual(code, 0, output)
        self.assertEqual((root / 'frontend' / '.env').read_text(), text)
        self.assertEqual(output.count('WARNING: frontend/.env sets VITE_TURN_SERVER'), 1)
        self.assertNotIn('203.0.113.7', output)

    def test_warning_only_reads_the_file(self):
        found = re.search(r'^warn_relay_address_in_app_env\(\) \{\n.*?^\}\n', read('scripts/launch.sh'), re.M | re.S)
        self.assertIsNotNone(found, 'the function is not there')
        cases = {
            'VITE_TURN_SERVER=203.0.113.7\n': True, 'export VITE_TURN_SERVER="203.0.113.7"\n': True,
            "X=1\n  VITE_TURN_SERVER='turn.example.com'\r\n": True, 'VITE_TURN_SERVER = 203.0.113.7': True,
            'VITE_TURN_SERVER: 203.0.113.7\n': True,
            'VITE_TURN_SERVER=\n': False, 'VITE_TURN_SERVER=""\n': False, "VITE_TURN_SERVER=''\n": False,
            'VITE_TURN_SERVER=\r\n': False, '# VITE_TURN_SERVER=203.0.113.7\n': False, 'X=1\n': False, None: False,
        }
        for text, warns in cases.items():
            with self.subTest(text=text), tempfile.TemporaryDirectory() as tmp:
                path = pathlib.Path(tmp) / '.env'
                if text is not None:
                    path.write_bytes(text.encode())
                    before = path.stat().st_mtime_ns
                done = subprocess.run(
                    ['bash', '-c', f'set -euo pipefail\n{found.group()}warn_relay_address_in_app_env\necho AFTER'],
                    env={'FRONTEND_ENV_FILE': str(path), 'PATH': '/usr/bin:/bin'}, capture_output=True, text=True)
                self.assertEqual((done.returncode, done.stdout), (0, 'AFTER\n'), done.stderr)
                self.assertEqual('VITE_TURN_SERVER' in done.stderr, warns)
                self.assertNotIn('203.0.113.7', done.stderr)
                self.assertEqual(path.exists(), text is not None)
                if text is not None:
                    self.assertEqual((path.read_bytes(), path.stat().st_mtime_ns), (text.encode(), before))

    def test_a_new_sign_in_key_is_said_before_it_is_written(self):
        # A run that writes .env again signs everyone out when the key is JWT_SECRET.
        words = 'everyone signs in again'
        root = self.install(READY)
        code, output, _ = self.run_script(root, '--reconfigure')
        self.assertEqual(code, 0, output)
        self.assertIn(words, output)
        self.assertLess(output.index(words), output.index('[launch] Generated config:'))
        for env, args in ((None, ()), (READY, ())):
            with self.subTest(first_run=env is None):
                code, output, _ = self.run_script(self.install(env), *args)
                self.assertEqual(code, 0, output)
                self.assertNotIn(words, output)

    def test_a_sign_in_key_kept_anywhere_else_is_said_too(self):
        words = 'everyone signs in again'
        colon = READY.replace('JWT_SECRET=', 'WABI_JWT_KEY: ')
        own = {'own key, no .env': (None, ()), 'own key, .env without one': (
            ''.join(line for line in READY.splitlines(True) if 'JWT' not in line), ('--reconfigure',))}
        for name, (env, args) in {**own, 'colon form': (colon, ('--reconfigure',))}.items():
            with self.subTest(case=name):
                root = self.install(env)
                if name in own:
                    (root / 'data/wabi-server').mkdir(parents=True)
                    (root / 'data/wabi-server/jwt_secret').write_text('q7' * 32)
                _, output, _ = self.run_script(root, *args)
                self.assertIn(words, output)
                self.assertLess(output.index(words), output.index('[launch] Generated config:'))
                self.assertNotIn('q7q7', output)
        _, output, _ = self.run_script(self.install(READY + 'WABI_JWT_KEY=""\n'), '--reconfigure')
        self.assertIn(words, output)
        kept = READY + 'WABI_JWT_KEY=' + 'k' * 40 + '\n'
        _, output, _ = self.run_script(self.install(kept), '--reconfigure')
        self.assertNotIn(words, output)

    def test_compose_image_never_reads_frontend_env(self):
        # Why a server built by docker compose never carried the address.
        ignored = read('.dockerignore').splitlines()
        self.assertIn('.env*', ignored)
        self.assertIn('**/.env*', ignored)
        for name in ('core/crates/wabi-server/Dockerfile', 'docker-compose.yml'):
            self.assertNotIn('VITE_TURN', read(name))


@unittest.skipUnless(windows.HAVE_PWSH, 'pwsh not installed')
class WindowsSetupRelayAddressTest(unittest.TestCase):
    KEYS = windows.WindowsEnvReadingTest.KEYS
    PUBLIC = windows.WindowsEnvReadingTest.PUBLIC
    setUp = windows.WindowsEnvReadingTest.setUp
    OLD = 'VITE_TURN_SERVER=203.0.113.5\nVITE_TURN_PORT=3478\nVITE_USE_TURNS=false\n'

    def run_twice(self, env: str | None, frontend: str | None, public_ip: str = PUBLIC) -> dict:
        """Two runs in one folder; the files and the output are the first run's."""
        with tempfile.TemporaryDirectory(prefix='wabi-win-address-') as tmp:
            tmp_path = pathlib.Path(tmp)
            root = windows.make_root(tmp_path, env, None if frontend is None else {'frontend/.env': frontend})
            first = windows.run_in_root(tmp_path, root, public_ip, True)
            self.assertEqual(first['code'], 0, first['stderr'][-2000:])
            first['copies'] = {p.relative_to(root).as_posix().partition('.bak-')[0]: p.read_bytes()
                               for p in root.rglob('*.bak-*')}
            second = windows.run_in_root(tmp_path, root, public_ip, True)
            for name in ('env', 'frontend_env', 'files'):
                self.assertTrue(second[name] == first[name], f'a second run changed {name}')
            return first

    def assert_no_address(self, raw: bytes):
        for name in NAMES:
            self.assertFalse(name.encode() in raw, f'{name} is still there')

    def test_a_new_set_up_writes_no_relay_address(self):
        out = self.run_twice(None, None)
        self.assert_no_address(out['env'])
        self.assert_no_address(out['frontend_env'])
        self.assertIn(b'TURN_EXTERNAL_IP=203.0.113.5', out['env'])
        for name in (b'VITE_SOCKET_URL=', b'VITE_GIPHY_API_KEY=', b'VITE_VIDEO_COMPRESSION_CLIENT_METRICS='):
            self.assertIn(name, out['frontend_env'])

    def test_a_rerun_removes_the_old_lines_and_keeps_a_copy(self):
        for end in ('\n', '\r\n'):
            for public_ip in (self.PUBLIC, ''):
                with self.subTest(end=end, public_ip=public_ip):
                    env = f'# mine\n{self.KEYS}TURN_EXTERNAL_IP={self.PUBLIC}\n{self.OLD}FOO=bar\n'.replace('\n', end)
                    frontend = f'VITE_SOCKET_URL=\n{self.OLD}VITE_MINE=1\n'.replace('\n', end)
                    out = self.run_twice(env, frontend, public_ip)
                    self.assertTrue(out['copies']['.env'] == env.encode(), 'no copy of the old .env')
                    self.assertTrue(out['copies']['frontend/.env'] == frontend.encode(), 'no copy of the old file')
                    for raw, lines in ((out['env'], f'# mine\n{self.KEYS}TURN_EXTERNAL_IP={self.PUBLIC}\nFOO=bar\n'),
                                       (out['frontend_env'], 'VITE_SOCKET_URL=\nVITE_MINE=1\n')):
                        self.assert_no_address(raw)
                        self.assertTrue(raw.startswith(lines.replace('\n', end).encode()), 'another line changed')
                        self.assertEqual(raw.count(b'\n') == raw.count(b'\r\n'), end == '\r\n')
                    for name in NAMES:
                        self.assertEqual(out['stdout'].count(f'    {name} (removed)'), 2)

    def test_a_relay_set_up_in_the_app_on_purpose_stays(self):
        # No script ever wrote a user name or a password for the app.
        # And none wrote a name in place of an address: a STUN server of its own.
        for line in ('VITE_TURN_USERNAME=calls\n', "export VITE_TURN_PASSWORD='q7-password'\n", 'VITE_TURN_USERNAME: calls\n', ''):
            with self.subTest(line=line.partition('=')[0]):
                frontend = self.OLD.replace('203.0.113.5', 'turn.example.com') + line
                out = self.run_twice(self.KEYS + self.OLD, frontend)
                self.assertTrue(out['frontend_env'].startswith(frontend.encode()), 'a line changed')
                self.assert_no_address(out['env'])
                self.assertIn('left the VITE_TURN lines in frontend/.env as they are', out['stdout'])
                self.assertNotIn('q7', out['stdout'])
        for own in ('2001:db8::1', '203.0.113.5/192.0.2.4'):
            out = self.run_twice(self.KEYS, self.OLD.replace('203.0.113.5', own))
            self.assert_no_address(out['frontend_env'])
        out = self.run_twice(self.KEYS, self.OLD + 'VITE_TURN_USERNAME=\nVITE_TURN_PASSWORD=""\n')
        self.assert_no_address(out['frontend_env'])

    def test_a_line_in_another_form_is_named(self):
        out = self.run_twice(self.KEYS, 'VITE_TURN_SERVER: 203.0.113.5\n')
        self.assertTrue(out['frontend_env'].startswith(b'VITE_TURN_SERVER: 203.0.113.5\n'))
        self.assertIn("VITE_TURN_SERVER in frontend/.env is written without '='", out['stdout'])


class TurnSetupDocsTest(unittest.TestCase):
    def test_turn_setup_says_build_time_values_are_public(self):
        doc = ' '.join(read('docs/deployment/TURN_SETUP.md').split())
        for words in ('VITE_TURN_SERVER', '.dockerignore', 'frontend/.env', 'reconfigure',
                      'It does not make it a secret'):
            self.assertIn(words, doc)
        self.assertNotIn('which the setup scripts write', doc)
        for sentence in doc.split('. '):
            with self.subTest(sentence=sentence[:80]):
                self.assertNotRegex(sentence, 'setup scripts write[^.]*VITE_TURN|VITE_TURN[^.]*setup scripts write')
                if 'setup scripts' in sentence and 'VITE_TURN_SERVER' in sentence:
                    self.assertIn('before', sentence.lower())
                self.assertFalse('setup-forWindows.ps1' in sentence and 'signs everyone out' in sentence)

    def test_every_name_the_app_reads_is_listed(self):
        used = set()
        for path in (ROOT / 'frontend' / 'src').rglob('*'):
            if path.suffix in ('.ts', '.svelte', '.js'):
                used |= set(re.findall(r'import\.meta\.env\.(VITE_[A-Z0-9_]+)', path.read_text()))
        doc = read('docs/deployment/TURN_SETUP.md')
        part = doc[doc.index('## Values compiled into the app are public'):doc.index('**Which builds read')]
        self.assertGreater(len(used), 5)
        self.assertEqual(used - set(re.findall(r'VITE_[A-Z0-9_]+', part)), set())


if __name__ == '__main__':
    unittest.main()
