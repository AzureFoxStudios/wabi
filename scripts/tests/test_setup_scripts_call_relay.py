"""scripts/launch.sh switches the server's call relay on only when it starts coturn.

The server reads WABI_TURN_ENABLED, WABI_TURN_URI and WABI_TURN_SECRET or
TURN_HMAC_KEY (core/crates/wabi-server/src/config.rs); coturn reads
TURN_HMAC_KEY (docker-compose.yml, turn-server/turnserver.conf.template).
These tests run the launch.sh functions against a temporary .env.

They cannot prove that compose recreates the containers with the new values,
that coturn accepts the server's relay passwords, that the ports are reachable
from outside, or that a real call between two networks connects.
"""

import ipaddress
import json
import os
import pathlib
import re
import shlex
import shutil
import struct
import subprocess
import tempfile
import time
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
LAUNCH = ROOT / 'scripts' / 'launch.sh'
CONFIG_RS = ROOT / 'core' / 'crates' / 'wabi-server' / 'src' / 'config.rs'
COMPOSE = ROOT / 'docker-compose.yml'
TEMPLATE = ROOT / 'turn-server' / 'turnserver.conf.template'
TURN_URIS = json.loads((ROOT / 'scripts' / 'tests' / 'fixtures' / 'turn_uris.json').read_text())
ENV_SHAPES = json.loads((ROOT / 'scripts' / 'tests' / 'fixtures' / 'call-relay-env-shapes.json').read_text())
CALL_RELAY_LIB = ROOT / 'scripts' / 'lib' / 'call-relay.sh'

FUNCTIONS = ['upsert_env_file_key', 'generate_secret',
             'turn_relay_host_from_external_ip', 'settle_call_relay_env']

# The library defines turn_relay_host_from_external_ip; launch.sh defines the
# rest. Object names beginning with call_relay or _call_relay come from the
# library (see test_relay_rules_live_in_one_file).
LIBRARY_OBJECTS = ('turn_relay_host_from_external_ip',)


def launch_text() -> str:
    return LAUNCH.read_text()


def library_text() -> str:
    return CALL_RELAY_LIB.read_text()


def object_text(name: str) -> str:
    """A top-level function, from the library or, failing that, from launch.sh."""
    for source, label in ((library_text(), 'scripts/lib/call-relay.sh'),
                          (launch_text(), 'scripts/launch.sh')):
        match = re.search(r'^' + re.escape(name) + r'\(\) \{\n.*?^\}$', source, re.M | re.S)
        if match is not None:
            return match.group(0)
    raise AssertionError(f'{name} is not defined in scripts/lib/call-relay.sh or scripts/launch.sh')


def function_text(name: str) -> str:
    return object_text(name)


# The four names test_relay_rules_live_in_one_file has always looked for, then
# the names the rules had while they were nested in settle_call_relay_env.
OLD_RELAY_RULE_NAMES = (
    'call_relay_uri_ok', '_call_relay_ipv6_ok', '_call_relay_read', '_relay_where',
    '_relay_read', '_relay_verdict_of', '_relay_trim', '_relay_first_reading', '_relay_compare',
    '_relay_ipv4_ok', '_relay_ipv6_groups', '_relay_ipv6_ok', '_relay_uri_ok', '_relay_uri_reason',
    '_relay_uri_where')


def relay_rules_defined_in(text: str) -> list:
    """The relay rules that text defines for itself, at any indent."""
    names = set(OLD_RELAY_RULE_NAMES) | set(re.findall(r'(?m)^(\w+)\(\) \{', library_text()))
    return sorted(names & set(re.findall(r'(?m)^\s*(\w+)\(\)\s*\{', text)))


def shell_environment(lang: str | None = None, drop=()) -> dict:
    """The caller's environment without anything that changes how .env is read."""
    drop = ('WABI_TURN_', 'TURN_', 'LAUNCH_CALL_RELAY', 'RELAY_', *drop)
    if lang is not None:
        # LC_ALL and the LC_* names win over LANG, so they would decide instead.
        drop += ('LC_', 'LANG')
    env = {k: v for k, v in os.environ.items() if not k.startswith(drop)}
    if lang is not None:
        env['LANG'] = lang
    return env


def top_level_lines(text: str):
    """Yield (index, line) for lines outside function bodies and heredocs."""
    depth = 0
    heredoc_end = None
    for index, line in enumerate(text.splitlines()):
        if heredoc_end is not None:
            if line == heredoc_end:
                heredoc_end = None
            continue
        if re.match(r'^[A-Za-z_][A-Za-z0-9_]*\(\) \{$', line):
            depth += 1
            continue
        if depth and line == '}':
            depth -= 1
            continue
        heredoc = re.search(r'<<-?\s*[\'"]?(\w+)[\'"]?', line)
        if heredoc:
            heredoc_end = heredoc.group(1)
        if depth == 0:
            yield index, line


class LaunchShCallRelayTest(unittest.TestCase):
    def run_settle(self, env_text: str | bytes, profile: bool, env_file: pathlib.Path | None = None,
                   extra: str = '', lang: str | None = None):
        if env_file is None:
            directory = tempfile.mkdtemp()
            self.addCleanup(lambda: subprocess.run(['rm', '-rf', directory]))
            env_file = pathlib.Path(directory) / '.env'
            env_file.write_bytes(env_text if isinstance(env_text, bytes) else env_text.encode())
        functions = '\n'.join(function_text(name) for name in FUNCTIONS)
        script = '\n'.join([
            'set -euo pipefail',
            f'source {str(CALL_RELAY_LIB)!r}',
            functions,
            extra,
            f'ENV_FILE={str(env_file)!r}',
            f'USE_TURN_PROFILE={"true" if profile else "false"}',
            'COMPOSE_DISPLAY="docker compose"',
            'COMPOSE_FILE=docker-compose.yml',
            'set -a; source "$ENV_FILE"; set +a',
            'settle_call_relay_env',
            'echo "EXPORT TURN_HMAC_KEY=$(printenv TURN_HMAC_KEY || true)"',
            'echo "EXPORT WABI_TURN_ENABLED=$(printenv WABI_TURN_ENABLED || true)"',
            'echo "EXPORT WABI_TURN_URI=$(printenv WABI_TURN_URI || true)"',
        ])
        result = subprocess.run(['bash', '-c', script], capture_output=True, text=True, errors='replace',
                                env=shell_environment(lang))
        output = result.stdout + result.stderr
        exports = dict(re.findall(r'^EXPORT (\w+)=(.*)$', result.stdout, re.M))
        return env_file, result.returncode, output, exports

    @staticmethod
    def file_values(env_file: pathlib.Path) -> dict:
        values = {}
        for line in env_file.read_text().splitlines():
            if '=' in line and not line.startswith('#'):
                key, value = line.split('=', 1)
                values[key] = value
        return values

    # 1
    def test_public_ip_switches_relay_on_and_never_prints_the_secret(self):
        env_file, code, output, exports = self.run_settle(
            'TURN_HMAC_KEY=k1\nTURN_EXTERNAL_IP=203.0.113.7\n', profile=True)
        self.assertEqual(code, 0, output)
        values = self.file_values(env_file)
        self.assertEqual(values.get('WABI_TURN_ENABLED'), 'true')
        self.assertEqual(values.get('WABI_TURN_URI'), 'turn:203.0.113.7:3478')
        self.assertEqual(values.get('LAUNCH_CALL_RELAY_SWITCH'), 'on')
        self.assertEqual(values.get('TURN_HMAC_KEY'), 'k1')
        self.assertEqual(exports['WABI_TURN_ENABLED'], 'true')
        self.assertEqual(exports['WABI_TURN_URI'], 'turn:203.0.113.7:3478')
        self.assertEqual(exports['TURN_HMAC_KEY'], 'k1')
        self.assertIn('Call relay: on', output)
        self.assertNotIn('k1', output.replace('EXPORT TURN_HMAC_KEY=k1', ''))

    # 2
    def test_old_script_file_gets_a_new_shared_secret(self):
        env_file, code, output, exports = self.run_settle(
            'TURN_SHARED_SECRET=old\nTURN_EXTERNAL_IP=203.0.113.7\n', profile=True)
        self.assertEqual(code, 0, output)
        values = self.file_values(env_file)
        key = values.get('TURN_HMAC_KEY', '')
        self.assertNotEqual(key, '')
        self.assertNotEqual(key, 'old')
        self.assertEqual(values.get('TURN_SHARED_SECRET'), 'old')
        self.assertEqual(exports['TURN_HMAC_KEY'], key)
        visible = output.replace(f'EXPORT TURN_HMAC_KEY={key}', '')
        self.assertIn('TURN_SHARED_SECRET', visible)
        self.assertNotIn(key, visible)
        self.assertNotIn('=old', visible)
        self.assertEqual(values.get('WABI_TURN_ENABLED'), 'true')

    # 3
    def test_placeholder_secret_is_replaced(self):
        for placeholder in ['REPLACE_ME_openssl_rand_base64_32', 'replace_with_long_random_shared_secret', '']:
            with self.subTest(placeholder=placeholder):
                env_file, code, output, _ = self.run_settle(
                    f'TURN_HMAC_KEY={placeholder}\nTURN_EXTERNAL_IP=203.0.113.7\n', profile=True)
                self.assertEqual(code, 0, output)
                key = self.file_values(env_file).get('TURN_HMAC_KEY', '')
                self.assertNotEqual(key, '')
                self.assertNotEqual(key, placeholder)
                self.assertFalse(key.startswith(('REPLACE_ME', 'replace_with')))

    def test_placeholder_secret_with_a_comment_is_replaced(self):
        # Every reading of the line is a placeholder, so coturn and the server
        # would both get one; the line is replaced in place.
        for line in ('TURN_HMAC_KEY=REPLACE_ME # generate', 'TURN_HMAC_KEY=replace_with_x # x',
                     'TURN_HMAC_KEY="REPLACE_ME" # x'):
            with self.subTest(line=line):
                env_file, code, output, exports = self.run_settle(
                    line + '\nTURN_EXTERNAL_IP=203.0.113.7\n', profile=True)
                self.assertEqual(code, 0, output)
                lines = [l for l in env_file.read_text().splitlines() if l.startswith('TURN_HMAC_KEY=')]
                self.assertEqual(len(lines), 1, lines)
                key = lines[0].split('=', 1)[1]
                self.assertNotIn('#', key)
                self.assertNotEqual(key, '')
                self.assertFalse(key.startswith(('REPLACE_ME', 'replace_with', '"')))
                self.assertEqual(exports['TURN_HMAC_KEY'], key)
                self.assertEqual(self.file_values(env_file).get('WABI_TURN_ENABLED'), 'true')

    def test_key_with_a_comment_is_not_called_shared(self):
        # coturn gets bash's reading through Compose interpolation; the server
        # reads env_file, which may keep the comment. They may differ.
        fresh = 'TURN_HMAC_KEY=k1 # mine\nTURN_EXTERNAL_IP=203.0.113.7\n'
        env_file, code, output, _ = self.run_settle(fresh, profile=True)
        self.assertEqual(code, 0, output)
        self.assertEqual(env_file.read_bytes(), fresh.encode(), output)
        self.assertIn('Call relay: off', output)
        self.assertIn('may read TURN_HMAC_KEY in .env differently', output)
        self.assertNotIn('share TURN_HMAC_KEY', output)
        self.assertNotIn('k1', output.replace('EXPORT TURN_HMAC_KEY=k1', ''))
        for uri in ('turn:203.0.113.7:3478', 'turn:relay.example.org:3478'):
            with self.subTest(uri=uri):
                text = fresh + f'WABI_TURN_ENABLED=true\nWABI_TURN_URI={uri}\n'
                env_file, code, output, _ = self.run_settle(text, profile=True)
                self.assertEqual(code, 0, output)
                self.assertEqual(env_file.read_bytes(), text.encode(), output)
                self.assertIn('may read TURN_HMAC_KEY in .env differently', output)
                self.assertNotIn('share TURN_HMAC_KEY', output)
                self.assertNotIn('WABI_TURN_SECRET', output)
        # Without coturn the server alone reads the line: nothing to compare.
        text = fresh + 'WABI_TURN_ENABLED=true\nWABI_TURN_URI=turn:relay.example.org:3478\n'
        env_file, code, output, _ = self.run_settle(text, profile=False)
        self.assertEqual(code, 0, output)
        self.assertNotIn('differently', output)

    # 4
    def test_unreachable_addresses_keep_relay_off_until_a_public_one_is_set(self):
        cases = {
            '127.0.0.1': False,
            '192.168.1.10': True,
            '10.0.0.5': True,
            '100.64.0.1': True,
            '172.16.0.1': True,
            'fd00::1': True,
            'fe80::1': True,
            '0.0.0.0': False,
            '256.1.1.1': False,
            'turn.example': False,
        }
        for address, private in cases.items():
            with self.subTest(address=address):
                env_file, code, output, exports = self.run_settle(
                    f'TURN_HMAC_KEY=k1\nTURN_EXTERNAL_IP={address}\n', profile=True)
                self.assertEqual(code, 0, output)
                text = env_file.read_text()
                self.assertNotIn('WABI_TURN_', text)
                self.assertNotIn('LAUNCH_CALL_RELAY_SWITCH', text)
                self.assertIn('Call relay: off', output)
                self.assertEqual(exports['WABI_TURN_ENABLED'], '')
                if private:
                    self.assertIn('private address', output)
                else:
                    self.assertNotIn('private address', output)
                env_file.write_text(text.replace(f'TURN_EXTERNAL_IP={address}', 'TURN_EXTERNAL_IP=203.0.113.7'))
                _, code, output, _ = self.run_settle('', profile=True, env_file=env_file)
                self.assertEqual(code, 0, output)
                values = self.file_values(env_file)
                self.assertEqual(values.get('WABI_TURN_ENABLED'), 'true')
                self.assertEqual(values.get('WABI_TURN_URI'), 'turn:203.0.113.7:3478')

    # 5 (192.0.2.0/24 is a public documentation range and counts as public)
    def test_ipv6_brackets_and_public_part_of_a_pair(self):
        cases = {
            '2001:db8::7': 'turn:[2001:db8::7]:3478',
            '203.0.113.7/172.17.0.2': 'turn:203.0.113.7:3478',
            '192.0.2.10': 'turn:192.0.2.10:3478',
        }
        for address, uri in cases.items():
            with self.subTest(address=address):
                env_file, code, output, _ = self.run_settle(
                    f'TURN_HMAC_KEY=k1\nTURN_EXTERNAL_IP={address}\n', profile=True)
                self.assertEqual(code, 0, output)
                self.assertEqual(self.file_values(env_file).get('WABI_TURN_URI'), uri)

    # 6
    def test_operator_uri_without_enabled_is_left_alone(self):
        text = 'TURN_HMAC_KEY=k1\nTURN_EXTERNAL_IP=203.0.113.7\nWABI_TURN_URI=turn:turn.example.com:3478\n'
        env_file, code, output, _ = self.run_settle(text, profile=True)
        self.assertEqual(code, 0, output)
        self.assertEqual(env_file.read_text(), text)
        self.assertIn('set WABI_TURN_ENABLED=true yourself', output)

    # 7
    def test_empty_turn_secret_line(self):
        text = 'TURN_HMAC_KEY=k1\nTURN_EXTERNAL_IP=203.0.113.7\nWABI_TURN_SECRET=\n'
        env_file, code, output, _ = self.run_settle(text, profile=True)
        self.assertEqual(code, 0, output)
        self.assertEqual(env_file.read_text(), text)
        self.assertIn('WABI_TURN_SECRET', output)
        self.assertIn('Call relay: off', output)

        text = ('TURN_HMAC_KEY=k1\nTURN_EXTERNAL_IP=203.0.113.7\nWABI_TURN_SECRET=\n'
                'WABI_TURN_ENABLED=true\nWABI_TURN_URI=turn:203.0.113.7:3478\n')
        for profile in (True, False):
            with self.subTest(profile=profile):
                env_file, code, output, _ = self.run_settle(text, profile=profile)
                self.assertEqual(code, 1, output)
                self.assertIn('WABI_TURN_SECRET', output)

    # 8
    def test_differing_turn_secret(self):
        text = 'TURN_HMAC_KEY=k1\nTURN_EXTERNAL_IP=203.0.113.7\nWABI_TURN_SECRET=other\n'
        env_file, code, output, _ = self.run_settle(text, profile=True)
        self.assertEqual(code, 0, output)
        self.assertEqual(env_file.read_text(), text)
        self.assertIn('WABI_TURN_SECRET', output)
        self.assertIn('TURN_HMAC_KEY', output)
        self.assertNotIn('other', output)

    def test_a_space_after_a_secret_is_not_a_difference(self):
        # Compose and bash both drop it, so coturn and the server get one secret.
        for name, secrets in (
                ('after the key', 'TURN_HMAC_KEY=k1 \nWABI_TURN_SECRET=k1\n'),
                ('after the secret', 'TURN_HMAC_KEY=k1\nWABI_TURN_SECRET=k1 \n'),
                ('after a key in quotes', 'TURN_HMAC_KEY="k1" \nWABI_TURN_SECRET=k1\n'),
                ('after the only secret', 'TURN_HMAC_KEY="k1" \n')):
            for switch in ('', 'WABI_TURN_ENABLED=true\nWABI_TURN_URI=turn:203.0.113.7:3478\n'):
                with self.subTest(space=name, switch=bool(switch)):
                    env_file, code, output, _ = self.run_settle(
                        secrets + 'TURN_EXTERNAL_IP=203.0.113.7\n' + switch, profile=True)
                    self.assertEqual(code, 0, output)
                    self.assertEqual(self.file_values(env_file).get('WABI_TURN_ENABLED'), 'true', output)
                    self.assertTrue(env_file.read_text().startswith(secrets), 'a secret line changed')
                    self.assertIn('Call relay: on at turn:203.0.113.7:3478', output)
                    self.assertNotIn('Warning', output)

    def test_a_relay_line_inside_a_note_is_left_alone(self):
        # Compose and bash both read it as text of the other key.
        on = 'WABI_TURN_ENABLED=true\nWABI_TURN_URI=turn:203.0.113.7:3478\n'
        for name, text, words in (
                ('a placeholder key', 'NOTE="to fill in:\nTURN_HMAC_KEY=REPLACE_ME\nend"\n',
                 'cannot read the relay secret in .env for sure'),
                ('a placeholder key and a comment',
                 "NOTE='to fill in:\nTURN_HMAC_KEY=REPLACE_ME # openssl rand\nend'\n",
                 'cannot read the relay secret in .env for sure'),
                ('an old switch', 'TURN_HMAC_KEY=k1\n' + on + 'NOTE="old:\nWABI_TURN_ENABLED=false\nend"\n',
                 'WABI_TURN_ENABLED line in .env')):
            with self.subTest(note=name):
                text = 'TURN_EXTERNAL_IP=203.0.113.7\n' + text
                env_file, code, output, _ = self.run_settle(text, profile=True)
                self.assertEqual(code, 0, output)
                self.assertTrue(env_file.read_text() == text, 'a line of .env changed')
                self.assertNotIn('WABI_TURN_ENABLED=false in .env', output)
                self.assertIn(words, output)

    # 9
    def test_values_the_server_refuses_stop_the_script(self):
        for value, profile in [('maybe', True), ('maybe', False), ('', False), ('', True)]:
            with self.subTest(value=value, profile=profile):
                text = f'TURN_HMAC_KEY=k1\nTURN_EXTERNAL_IP=203.0.113.7\nWABI_TURN_ENABLED={value}\n'
                env_file, code, output, _ = self.run_settle(text, profile=profile)
                self.assertEqual(code, 1, output)
                self.assertIn('WABI_TURN_ENABLED', output)
                self.assertEqual(env_file.read_text(), text)

    def test_enabled_without_uri_stops_the_script(self):
        text = 'TURN_HMAC_KEY=k1\nTURN_EXTERNAL_IP=203.0.113.7\nWABI_TURN_ENABLED=true\n'
        for profile in (True, False):
            with self.subTest(profile=profile):
                env_file, code, output, _ = self.run_settle(text, profile=profile)
                self.assertEqual(code, 1, output)
                self.assertIn('WABI_TURN_URI', output)

    # 10
    def test_operator_off_switch_is_kept(self):
        text = 'TURN_HMAC_KEY=k1\nTURN_EXTERNAL_IP=203.0.113.7\nWABI_TURN_ENABLED=false\n'
        env_file, code, output, _ = self.run_settle(text, profile=True)
        self.assertEqual(code, 0, output)
        self.assertEqual(env_file.read_text(), text)
        self.assertIn('Call relay: off', output)

    # 11
    def test_script_switch_follows_the_profile(self):
        env_file, code, output, _ = self.run_settle(
            'TURN_HMAC_KEY=k1\nTURN_EXTERNAL_IP=203.0.113.7\n', profile=True)
        self.assertEqual(code, 0, output)
        self.assertEqual(self.file_values(env_file).get('LAUNCH_CALL_RELAY_SWITCH'), 'on')

        _, code, output, exports = self.run_settle('', profile=False, env_file=env_file)
        self.assertEqual(code, 0, output)
        values = self.file_values(env_file)
        self.assertEqual(values.get('WABI_TURN_ENABLED'), 'false')
        self.assertEqual(values.get('LAUNCH_CALL_RELAY_SWITCH'), 'paused')
        self.assertEqual(values.get('WABI_TURN_URI'), 'turn:203.0.113.7:3478')
        self.assertEqual(exports['WABI_TURN_ENABLED'], 'false')
        self.assertIn('Call relay: off', output)
        self.assertIn('--profile turn stop coturn', output)

        _, code, output, exports = self.run_settle('', profile=True, env_file=env_file)
        self.assertEqual(code, 0, output)
        values = self.file_values(env_file)
        self.assertEqual(values.get('WABI_TURN_ENABLED'), 'true')
        self.assertEqual(values.get('LAUNCH_CALL_RELAY_SWITCH'), 'on')
        self.assertEqual(exports['WABI_TURN_ENABLED'], 'true')
        self.assertIn('Call relay: on', output)

    # 12
    def test_operator_on_switch_is_kept_without_coturn(self):
        text = ('TURN_HMAC_KEY=k1\nTURN_EXTERNAL_IP=203.0.113.7\nWABI_TURN_ENABLED=true\n'
                'WABI_TURN_URI=turn:turn.example.com:3478\n')
        env_file, code, output, _ = self.run_settle(text, profile=False)
        self.assertEqual(code, 0, output)
        self.assertEqual(env_file.read_text(), text)
        self.assertIn('set by you', output)

    def test_operator_uri_with_another_ip_is_kept_with_a_warning(self):
        text = ('TURN_HMAC_KEY=k1\nTURN_EXTERNAL_IP=203.0.113.7\nWABI_TURN_ENABLED=true\n'
                'WABI_TURN_URI=turn:198.51.100.4:3478\n')
        env_file, code, output, _ = self.run_settle(text, profile=True)
        self.assertEqual(code, 0, output)
        self.assertEqual(env_file.read_text(), text)
        self.assertIn('198.51.100.4', output)
        self.assertIn('203.0.113.7', output)
        # One merged line names both addresses; the old step (b) warning is gone.
        self.assertEqual(output.count('not that relay'), 1, output)
        self.assertIn('which names 198.51.100.4, while TURN_EXTERNAL_IP gives 203.0.113.7', output)
        self.assertNotIn('points at', output)
        self.assertNotIn('share TURN_HMAC_KEY', output)

    def test_an_address_that_may_be_this_machine_is_not_called_another_relay(self):
        # A LAN or tailnet address, the other IP family and the same IPv6 network
        # can all belong to the machine TURN_EXTERNAL_IP names.
        for external, relay in (('203.0.113.7', '192.168.1.10'), ('203.0.113.7', '100.64.0.1'),
                                ('203.0.113.7', '[2001:db8::7]'), ('2001:db8::7', '203.0.113.7'),
                                ('2001:db8::7', '[2001:db8::8]')):
            for secret_line, says in (('', f'If turn:{relay}:3478 points at this machine'),
                                      ('WABI_TURN_SECRET=zq-outside\n',
                                       'If WABI_TURN_URI names the coturn this run started'),
                                      ('export WABI_TURN_SECRET=zq-outside\n', 'as far as launch.sh can tell')):
                with self.subTest(external=external, relay=relay, secret_line=secret_line.split('=')[0]):
                    text = (f'TURN_HMAC_KEY=k1\nTURN_EXTERNAL_IP={external}\nWABI_TURN_ENABLED=true\n'
                            f'WABI_TURN_URI=turn:{relay}:3478\n{secret_line}')
                    env_file, code, output, _ = self.run_settle(text, profile=True)
                    self.assertEqual(code, 0, output)
                    self.assertEqual(env_file.read_text(), text)
                    self.assertNotIn('not that relay', output)
                    self.assertIn(says, output)

    def test_outside_relay_with_its_own_secret_is_not_told_to_change_it(self):
        base = ('TURN_HMAC_KEY=k1\nTURN_EXTERNAL_IP=203.0.113.7\nWABI_TURN_ENABLED=true\n'
                'WABI_TURN_SECRET=zq-outside\n')
        # (a) A literal address that is certainly not this machine.
        text = base + 'WABI_TURN_URI=turns:198.51.100.4:443\n'
        env_file, code, output, _ = self.run_settle(text, profile=True)
        self.assertEqual(code, 0, output)
        self.assertEqual(env_file.read_text(), text)
        self.assertEqual(output.count('not that relay'), 1, output)
        self.assertIn(
            '[launch] Call relay: on, using WABI_TURN_URI from .env (set by you), which names '
            '198.51.100.4, while TURN_EXTERNAL_IP gives 203.0.113.7. The coturn this run started '
            'is not that relay; that relay must use the same secret as the server. If '
            'WABI_TURN_URI should name this machine, fix it.', output)
        self.assertNotIn('points at', output)
        self.assertNotIn('Remove WABI_TURN_SECRET', output)
        self.assertNotIn('calls cannot use it', output)
        self.assertNotIn('share TURN_HMAC_KEY', output)
        self.assertNotIn('zq-outside', output)
        # (b) A host name: launch.sh cannot tell where it points.
        text = base + 'WABI_TURN_URI=turns:relay.example.net:443\n'
        env_file, code, output, _ = self.run_settle(text, profile=True)
        self.assertEqual(code, 0, output)
        self.assertEqual(env_file.read_text(), text)
        self.assertIn('If WABI_TURN_URI names the coturn this run started', output)
        self.assertNotIn('calls cannot use it', output)
        self.assertNotIn('not that relay', output)
        self.assertNotIn('zq-outside', output)
        # A host name with the same secret: the shared line, said conditionally.
        text = ('TURN_HMAC_KEY=k1\nTURN_EXTERNAL_IP=203.0.113.7\nWABI_TURN_ENABLED=true\n'
                'WABI_TURN_URI=turn:Relay.Example.Net.:3478\nWABI_TURN_SECRET=k1\n')
        env_file, code, output, _ = self.run_settle(text, profile=True)
        self.assertEqual(code, 0, output)
        self.assertIn('[launch] Call relay: on at turn:Relay.Example.Net.:3478. If '
                      'turn:Relay.Example.Net.:3478 points at this machine, '
                      'coturn and the server share TURN_HMAC_KEY', output)
        self.assertNotIn('k1', '\n'.join(l for l in output.splitlines() if l.startswith('[launch]')))
        # The same address written with capitals or a trailing dot is here.
        text = ('TURN_HMAC_KEY=k1\nTURN_EXTERNAL_IP=2001:db8::7\nWABI_TURN_ENABLED=true\n'
                'WABI_TURN_URI=turn:[2001:DB8::7]:3478\nWABI_TURN_SECRET=zq-outside\n')
        env_file, code, output, _ = self.run_settle(text, profile=True)
        self.assertEqual(code, 0, output)
        self.assertIn('Remove WABI_TURN_SECRET', output)
        self.assertIn('calls cannot use it until those two secrets match', output)
        self.assertNotIn('not that relay', output)
        self.assertNotIn('zq-outside', output)

    def test_outside_relay_is_named_even_when_the_secret_line_is_uncertain(self):
        # The URI line is certain and names another IP; only the secret line
        # is one launch.sh cannot read for sure. The operator is still told
        # that the bundled coturn is not that relay.
        base = 'TURN_HMAC_KEY=k1\nTURN_EXTERNAL_IP=203.0.113.7\nWABI_TURN_ENABLED=true\n'
        for secret_lines in ("WABI_TURN_SECRET='zq$out'\n", 'export WABI_TURN_SECRET=zq\n'):
            with self.subTest(secret_lines=secret_lines):
                text = base + 'WABI_TURN_URI=turns:198.51.100.4:443\n' + secret_lines
                env_file, code, output, _ = self.run_settle(text, profile=True)
                self.assertEqual(code, 0, output)
                self.assertEqual(env_file.read_text(), text)
                self.assertEqual(output.count('not that relay'), 1, output)
                self.assertIn('which names 198.51.100.4, while TURN_EXTERNAL_IP gives 203.0.113.7',
                              output)
                self.assertEqual(output.count('Call relay: on'), 1, output)
                self.assertNotIn('zq', output)
                self.assertNotIn('as far as launch.sh can tell', output)
        # TURN_HMAC_KEY uncertain, no WABI_TURN_SECRET.
        text = ("TURN_HMAC_KEY='k$1'\nTURN_EXTERNAL_IP=203.0.113.7\nWABI_TURN_ENABLED=true\n"
                'WABI_TURN_URI=turn:198.51.100.4:3478\n')
        env_file, code, output, _ = self.run_settle(text, profile=True)
        self.assertEqual(code, 0, output)
        self.assertEqual(env_file.read_text(), text)
        self.assertEqual(output.count('not that relay'), 1, output)
        self.assertNotIn('k$1', '\n'.join(l for l in output.splitlines() if l.startswith('[launch]')))

    def test_operator_on_switch_with_differing_secret_is_not_called_shared(self):
        # The server signs with WABI_TURN_SECRET; coturn checks TURN_HMAC_KEY.
        for enabled in ('true', '1'):
            with self.subTest(enabled=enabled):
                text = ('TURN_HMAC_KEY=k1\nTURN_EXTERNAL_IP=203.0.113.7\n'
                        f'WABI_TURN_ENABLED={enabled}\nWABI_TURN_URI=turn:203.0.113.7:3478\n'
                        'WABI_TURN_SECRET=zq-operator-secret\n')
                env_file, code, output, _ = self.run_settle(text, profile=True)
                self.assertEqual(code, 0, output)
                self.assertEqual(env_file.read_text(), text)
                self.assertIn('WABI_TURN_SECRET in .env differs from TURN_HMAC_KEY', output)
                self.assertNotIn('share TURN_HMAC_KEY', output)
                launch_lines = '\n'.join(l for l in output.splitlines() if l.startswith('[launch]'))
                self.assertNotIn('zq-operator-secret', launch_lines)
                self.assertNotIn('k1', launch_lines)

    def test_operator_on_switch_with_equal_secret_is_called_shared(self):
        text = ('TURN_HMAC_KEY=k1\nTURN_EXTERNAL_IP=203.0.113.7\nWABI_TURN_ENABLED=true\n'
                'WABI_TURN_URI=turn:203.0.113.7:3478\nWABI_TURN_SECRET=k1\n')
        env_file, code, output, _ = self.run_settle(text, profile=True)
        self.assertEqual(code, 0, output)
        self.assertEqual(env_file.read_text(), text)
        self.assertNotIn('differs', output)
        self.assertIn('Call relay: on at turn:203.0.113.7:3478. coturn and the server share TURN_HMAC_KEY', output)

    # The same file feeds config.rs turn_tests::turn_uri_fixture_matches_the_parser,
    # so a value listed here that TurnEndpoint::parse disagrees with fails cargo test.
    REFUSED_URIS = TURN_URIS['refused']
    ACCEPTED_URIS = TURN_URIS['accepted']

    def test_operator_uri_the_server_refuses_stops_the_script(self):
        for uri in self.REFUSED_URIS:
            for profile in (True, False):
                with self.subTest(uri=uri, profile=profile):
                    text = ('TURN_HMAC_KEY=k1\nTURN_EXTERNAL_IP=203.0.113.7\n'
                            f'WABI_TURN_ENABLED=true\nWABI_TURN_URI={uri}\n')
                    env_file, code, output, _ = self.run_settle(text, profile=profile)
                    self.assertEqual(code, 1, output)
                    self.assertIn('WABI_TURN_URI in .env is not an address the server accepts', output)
                    self.assertIn('line 4', output)
                    launch_lines = '\n'.join(l for l in output.splitlines() if l.startswith('[launch]'))
                    raw = uri.strip('"')
                    self.assertNotIn(raw, launch_lines)
                    self.assertNotIn('Call relay: on', output)
                    self.assertEqual(env_file.read_text(), text)

    def test_refused_relay_line_never_repeats_its_value(self):
        # A login or password written into WABI_TURN_URI must never be printed.
        # This cannot prove what a terminal, CI or journal keeps.
        cases = [
            ('WABI_TURN_ENABLED=true\nWABI_TURN_URI=turn:u:zq-pass@relay.example.org:3478\n',
             'WABI_TURN_URI', 'line 4', 'zq-pass', 'it contains a login (@)'),
            ('WABI_TURN_ENABLED=true\nWABI_TURN_URI=turn:relay.example.org/zq-path\n',
             'WABI_TURN_URI', 'line 4', 'zq-path', 'it contains a space, path, query or comment'),
            ('WABI_TURN_ENABLED=true\nWABI_TURN_URI=turn:[zq-brkt]:3478\n',
             'WABI_TURN_URI', 'line 4', 'zq-brkt', 'the host is not a valid name or IP address'),
            ('WABI_TURN_ENABLED=zq-maybe\n',
             'WABI_TURN_ENABLED', 'line 3', 'zq-maybe', 'is not true or false'),
        ]
        for tail, name, line, value, phrase in cases:
            for profile in (True, False):
                with self.subTest(value=value, profile=profile):
                    text = 'TURN_HMAC_KEY=k1\nTURN_EXTERNAL_IP=203.0.113.7\n' + tail
                    env_file, code, output, _ = self.run_settle(text, profile=profile)
                    self.assertEqual(code, 1, output)
                    self.assertEqual(env_file.read_text(), text)
                    self.assertIn(name, output)
                    self.assertIn(line, output)
                    self.assertIn(phrase, output)
                    self.assertNotIn(value, output)
                    self.assertNotIn('Call relay: on', output)

    def test_refused_relay_uri_names_the_line_in_force(self):
        text = ('TURN_HMAC_KEY=k1\nWABI_TURN_URI=turn:203.0.113.7:3478\nTURN_EXTERNAL_IP=203.0.113.7\n'
                'WABI_TURN_ENABLED=true\nWABI_TURN_URI=turn:host:99999\n')
        for profile in (True, False):
            with self.subTest(profile=profile):
                env_file, code, output, _ = self.run_settle(text, profile=profile)
                self.assertEqual(code, 1, output)
                self.assertEqual(env_file.read_text(), text)
                self.assertIn('line 5', output)
                self.assertIn('the port is not 1-65535', output)
                self.assertNotIn('99999', output)

    def test_operator_uri_the_server_accepts_passes(self):
        for uri in self.ACCEPTED_URIS:
            for profile in (True, False):
                with self.subTest(uri=uri, profile=profile):
                    text = ('TURN_HMAC_KEY=k1\nTURN_EXTERNAL_IP=203.0.113.7\n'
                            f'WABI_TURN_ENABLED=true\nWABI_TURN_URI={uri}\n')
                    env_file, code, output, _ = self.run_settle(text, profile=profile)
                    self.assertEqual(code, 0, output)
                    self.assertEqual(env_file.read_text(), text)
                    self.assertIn('Call relay: on', output)

    BASE = 'TURN_HMAC_KEY=k1\nTURN_EXTERNAL_IP=203.0.113.7\n'
    NBSP = ' '
    UNSURE = 'cannot be sure'

    # (lines after BASE, profiles, extra checks); every case keeps .env as it is.
    READ_LIKE_AN_ENV_FILE_CASES = [
        ('WABI_TURN_ENABLED=true # on\nWABI_TURN_URI=turn:203.0.113.7:3478\n',
         (True, False), {'unsure': True, 'absent': ['refuses to start']}),
        ('WABI_TURN_ENABLED=true\nWABI_TURN_URI=turn:relay.example.org:3478 # outside relay\n',
         (True, False), {'unsure': True}),
        ('WABI_TURN_ENABLED=true\nWABI_TURN_URI="turn:relay.example.org:3478" # x\n',
         (True, False), {'unsure': True}),
        ('WABI_TURN_ENABLED=true\nWABI_TURN_URI=turn:${TURN_EXTERNAL_IP}:3478\n',
         (True, False), {'unsure': True}),
        ('export WABI_TURN_ENABLED=true\nexport WABI_TURN_URI=turn:relay.example.org:3478\n',
         (True, False), {'unsure': True}),
        # Second reader #2: an uncertain switch next to a URI the server refuses.
        ('export WABI_TURN_ENABLED=true\nWABI_TURN_URI=turn:u@203.0.113.7\n',
         (True, False), {'unsure': True, 'absent': ['Call relay: on']}),
        ('WABI_TURN_SECRET=k1 # same\n', (True,), {'absent': ['differs']}),
        ('WABI_TURN_ENABLED=true\nWABI_TURN_URI=turn:203.0.113.7:3478' + NBSP + '\n',
         (True, False), {'unsure': True}),
        ('WABI_TURN_ENABLED=true' + NBSP + '\nWABI_TURN_URI=turn:203.0.113.7:3478\n',
         (True, False), {'unsure': True}),
        ('WABI_TURN_ENABLED=true\nexport WABI_TURN_URI=turn:u:zq-pass@relay.example.org:3478\n',
         (True, False), {'absent': ['zq-pass']}),
        # A non-printable edge inside quotes or before a comment: the server's
        # trim strips U+00A0, so launch.sh cannot be sure (#1 of the review).
        ('WABI_TURN_ENABLED=true\nWABI_TURN_URI="turn:203.0.113.7:3478' + NBSP + '"\n',
         (True, False), {'unsure': True, 'absent': ['refuses to start']}),
        ('WABI_TURN_ENABLED=true\nWABI_TURN_URI=turn:203.0.113.7:3478' + NBSP + ' # x\n',
         (True, False), {'unsure': True, 'absent': ['refuses to start']}),
        ('WABI_TURN_ENABLED="true' + NBSP + '"\nWABI_TURN_URI=turn:203.0.113.7:3478\n',
         (True, False), {'unsure': True, 'absent': ['refuses to start']}),
    ]

    def test_relay_lines_are_read_like_an_env_file(self):
        # Compose, docker-compose v1 and podman-compose may read a line
        # differently; launch.sh stops only when every reading is refused.
        # This cannot prove how any real Compose reads env_file.
        for tail, profiles, checks in self.READ_LIKE_AN_ENV_FILE_CASES:
            for profile in profiles:
                with self.subTest(tail=tail, profile=profile):
                    text = self.BASE + tail
                    env_file, code, output, _ = self.run_settle(text, profile=profile)
                    self.assertEqual(code, 0, output)
                    self.assertEqual(env_file.read_bytes(), text.encode(), output)
                    if checks.get('unsure'):
                        self.assertIn(self.UNSURE, output)
                    launch_lines = '\n'.join(l for l in output.splitlines() if l.startswith('[launch]'))
                    for absent in checks.get('absent', []):
                        self.assertNotIn(absent, launch_lines)

        # export lines: nothing is appended next to them.
        text = self.BASE + 'export WABI_TURN_ENABLED=true\nexport WABI_TURN_URI=turn:relay.example.org:3478\n'
        for profile in (True, False):
            with self.subTest(case='export-no-append', profile=profile):
                env_file, _, output, _ = self.run_settle(text, profile=profile)
                written = env_file.read_text()
                self.assertNotRegex(written, r'(?m)^WABI_TURN_ENABLED=')
                self.assertNotRegex(written, r'(?m)^WABI_TURN_URI=')

        # Windows line endings: the server trims both lines; coturn does not.
        text = (self.BASE + 'WABI_TURN_ENABLED=true\nWABI_TURN_URI=turn:203.0.113.7:3478\n').replace('\n', '\r\n')
        env_file, code, output, _ = self.run_settle(text, profile=False)
        self.assertEqual(code, 0, output)
        self.assertEqual(env_file.read_bytes(), text.encode())
        self.assertIn('Call relay: on', output)
        env_file, code, output, _ = self.run_settle(text, profile=True)
        self.assertEqual(code, 0, output)
        self.assertEqual(env_file.read_bytes(), text.encode())
        self.assertNotIn('Call relay: on at', output)
        self.assertIn(
            '[launch] Warning: .env has Windows line endings (CR). coturn gets TURN_HMAC_KEY and '
            'TURN_EXTERNAL_IP through this script with the CR kept and will not start. Save .env with '
            'Unix line endings (for example: cp .env .env.crlf-copy && sed -i "s/\\r$//" .env) and run again.',
            output)

        # An uncertain secret line: warn, change nothing, never print it.
        text = ('TURN_EXTERNAL_IP=203.0.113.7\nWABI_TURN_ENABLED=true\n'
                'WABI_TURN_URI=turn:relay.example.org:3478\nexport WABI_TURN_SECRET=zq-s\n')
        env_file, code, output, _ = self.run_settle(text, profile=False)
        self.assertEqual(code, 0, output)
        self.assertEqual(env_file.read_bytes(), text.encode())
        self.assertIn(self.UNSURE, output)
        self.assertNotIn('zq-s', output)

        # A quoted switch is read the same by every reader: still refused.
        text = self.BASE + 'WABI_TURN_ENABLED="true"\nWABI_TURN_URI=turn:u@203.0.113.7\n'
        for profile in (True, False):
            with self.subTest(case='quoted-switch-refused-uri', profile=profile):
                env_file, code, output, _ = self.run_settle(text, profile=profile)
                self.assertEqual(code, 1, output)
                self.assertEqual(env_file.read_bytes(), text.encode())

    @staticmethod
    def nested_function_text(name: str) -> str:
        match = re.search(r'^  ' + re.escape(name) + r'\(\) \{\n.*?^  \}$', launch_text(), re.M | re.S)
        if match is None:
            raise AssertionError(f'{name} is not defined in settle_call_relay_env')
        return match.group(0)

    @staticmethod
    def relay_rules_text(name: str) -> str:
        """A relay rule object from scripts/lib/call-relay.sh."""
        return object_text(name)

    def test_bash_value_is_one_of_the_readings(self):
        # bash `source` is only a partial check of how Compose reads a line:
        # it agrees with Compose on plain lines and differs on others.
        lines = [tail.split('\n')[i] for tail, _, _ in self.READ_LIKE_AN_ENV_FILE_CASES
                 for i in range(tail.count('\n'))]
        lines += ['WABI_TURN_ENABLED="true"', 'WABI_TURN_URI="turn:a b:3478"',
                  'WABI_TURN_URI=turn:host#x', 'WABI_TURN_URI=turn:hé.example',
                  'WABI_TURN_ENABLED=true\r', "WABI_TURN_SECRET='k1'\r"]

        def plain(line: str) -> bool:
            if 'export' in line or '$' in line or '\\' in line:
                return False
            unquoted = re.sub(r'"[^"]*"|\'[^\']*\'', '', line.split('=', 1)[1])
            return ' ' not in unquoted

        checked = 0
        for line in lines:
            if not plain(line):
                continue
            key = line.split('=', 1)[0]
            with self.subTest(line=line):
                directory = tempfile.mkdtemp()
                self.addCleanup(lambda d=directory: subprocess.run(['rm', '-rf', d]))
                env_file = pathlib.Path(directory) / '.env'
                env_file.write_bytes((line + '\n').encode())
                script = '\n'.join([
                    'set -euo pipefail',
                    self.relay_rules_text('call_relay_read'),
                    f'ENV_FILE={str(env_file)!r}',
                    f'call_relay_read "$ENV_FILE" {key}',
                    'printf "%s" "$RELAY_READINGS"',
                ])
                readings = subprocess.run(['bash', '-c', script], capture_output=True, check=True).stdout
                sourced = subprocess.run(
                    ['bash', '-c', f'set -a; source {str(env_file)!r}; printf "%s" "${{{key}}}"'],
                    capture_output=True, check=True).stdout
                self.assertIn(sourced, readings.split(b'\n'), readings)
                checked += 1
        self.assertGreater(checked, 6)

    def test_a_line_named_relay_env_file_changes_nothing(self):
        # The relay lines are read from .env and from no file .env names.
        directory = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(lambda: subprocess.run(['rm', '-rf', str(directory)]))
        other = directory / 'other.env'
        other.write_text('TURN_EXTERNAL_IP=203.0.113.7\n')
        text = ('TURN_HMAC_KEY=zq-operator-key\nTURN_EXTERNAL_IP=203.0.113.7\nWABI_TURN_ENABLED=true\n'
                'WABI_TURN_URI=turn:203.0.113.7:3478\n')
        named = text + f'RELAY_ENV_FILE={other}\n'
        plain_file, plain_code, plain_output, plain_exports = self.run_settle(text, profile=True)
        env_file, code, output, exports = self.run_settle(named, profile=True)
        self.assertTrue(env_file.read_text() == named, '.env was changed, going by another file')
        self.assertTrue(exports == plain_exports, 'coturn gets another key or relay setting')
        self.assertEqual((code, output), (plain_code, plain_output))

    def test_an_odd_byte_does_not_cost_the_operator_their_key(self):
        # A null byte in any line hid every relay line, and a byte that is not
        # UTF-8 hid its own line in a UTF-8 locale. The script then made a new key.
        rest = b'TURN_EXTERNAL_IP=203.0.113.7\nWABI_TURN_ENABLED=true\nWABI_TURN_URI=turn:203.0.113.7:3478\n'
        cases = {
            'a null byte in another line': b'NOTE=a\0b\nTURN_HMAC_KEY=zq-operator-key\n',
            'a Latin-1 comment on the key line': b'TURN_HMAC_KEY=zq-operator-key # cl\xe9\n',
        }
        for lang in ('C', 'C.UTF-8'):
            for name, lines in cases.items():
                with self.subTest(case=name, lang=lang):
                    env_file, code, output, exports = self.run_settle(lines + rest, profile=True, lang=lang)
                    self.assertEqual(code, 0, output)
                    self.assertTrue(env_file.read_bytes() == lines + rest, '.env was changed')
                    self.assertTrue(exports['TURN_HMAC_KEY'] == 'zq-operator-key', 'coturn gets another key')
                    self.assertNotIn('Wrote TURN_HMAC_KEY', output)

    # launch.sh gives coturn a value only when that value is in .env.
    IP_LINE = b'TURN_EXTERNAL_IP=203.0.113.7\n'
    NOT_WRITTEN = 'could not write the {} line in .env'

    @staticmethod
    def key_lines(env_file: pathlib.Path) -> list:
        return [line.split(b'=', 1)[1].decode('latin-1') for line in env_file.read_bytes().split(b'\n')
                if line.startswith(b'TURN_HMAC_KEY=')]

    @staticmethod
    def said(output: str) -> str:
        """What launch.sh said, without the EXPORT lines, which hold the key."""
        return '\n'.join(line for line in output.splitlines() if not line.startswith('EXPORT '))

    def assert_new_key_is_written_and_exported(self, env_file, code, output, exports):
        said = self.said(output)
        self.assertEqual(code, 0, said)
        keys = self.key_lines(env_file)
        self.assertEqual(len(keys), 1)
        self.assertFalse(keys[0] == '' or keys[0].startswith(('REPLACE_ME', 'replace_with', '"', "'")),
                         'the placeholder is still in .env')
        self.assertNotIn('#', keys[0], 'the comment is still on the key line')
        self.assertTrue(exports['TURN_HMAC_KEY'] == keys[0], 'coturn gets another key than .env holds')
        self.assertTrue(keys[0] not in said, 'the key was printed')
        self.assertIn('Wrote TURN_HMAC_KEY', said)
        self.assertIn(b'\nWABI_TURN_ENABLED=true\n', env_file.read_bytes())

    def test_a_key_is_named_only_when_it_was_written(self):
        # In a UTF-8 locale sed's "." does not match a byte that is not UTF-8.
        for lang in ('C', 'C.UTF-8'):
            with self.subTest(lang=lang):
                self.assert_new_key_is_written_and_exported(*self.run_settle(
                    b'TURN_HMAC_KEY=REPLACE_ME # cl\xe9 x\n' + self.IP_LINE, profile=True, lang=lang))
        # The line cannot be written: nothing says it was, and coturn gets no key.
        env_file, code, output, exports = self.run_settle(
            self.IP_LINE, profile=True, extra='upsert_env_file_key() { return 0; }')
        self.assertEqual(code, 0, self.said(output))
        self.assertEqual(env_file.read_bytes(), self.IP_LINE)
        self.assertIn(self.NOT_WRITTEN.format('TURN_HMAC_KEY'), self.said(output))
        self.assertNotIn('Wrote', self.said(output))
        self.assertTrue(exports['TURN_HMAC_KEY'] == '', 'coturn gets a key that is not in .env')
        self.assertEqual(exports['WABI_TURN_ENABLED'], '')

    def test_a_line_that_cannot_be_written_stops_the_later_writes(self):
        fresh = self.BASE.encode()
        script_on = (fresh + b'WABI_TURN_ENABLED=true\nWABI_TURN_URI=turn:203.0.113.7:3478\n'
                     b'LAUNCH_CALL_RELAY_SWITCH=on\n')
        cases = [
            # (the line that fails, .env, coturn, lines that must not be written after it)
            ('WABI_TURN_URI', fresh, True, (b'LAUNCH_CALL_RELAY_SWITCH=', b'WABI_TURN_ENABLED=')),
            ('LAUNCH_CALL_RELAY_SWITCH', fresh, True, (b'WABI_TURN_ENABLED=',)),
            ('WABI_TURN_ENABLED', fresh, True, ()),
            ('WABI_TURN_ENABLED', script_on, False, (b'LAUNCH_CALL_RELAY_SWITCH=paused',)),
            ('LAUNCH_CALL_RELAY_SWITCH', script_on, False, ()),
        ]
        for name, text, profile, absent in cases:
            with self.subTest(line=name, profile=profile):
                env_file, code, output, exports = self.run_settle(text, profile=profile, extra=(
                    'eval "original_$(declare -f upsert_env_file_key)"\n'
                    f'upsert_env_file_key() {{ [[ "$2" == {name} ]] || original_upsert_env_file_key "$@"; }}'))
                said = self.said(output)
                self.assertEqual(code, 0, said)
                self.assertEqual(said.count(self.NOT_WRITTEN.format(name)), 1, said)
                written = env_file.read_bytes()
                for line in absent:
                    self.assertNotIn(line, written)
                enabled = self.file_values(env_file).get('WABI_TURN_ENABLED', '')
                self.assertEqual(exports['WABI_TURN_ENABLED'], enabled)

    def test_a_placeholder_with_a_comment_that_is_not_ascii_is_replaced(self):
        # Compose drops the comment whatever letters it holds, and a placeholder
        # with an ASCII comment is replaced too
        # (test_placeholder_secret_with_a_comment_is_replaced).
        for line in (b'TURN_HMAC_KEY=REPLACE_ME # cl\xe9', b'TURN_HMAC_KEY=REPLACE_ME # cl\xc3\xa9',
                     b'TURN_HMAC_KEY="replace_with_x"\t# cl\xe9'):
            for lang in ('C', 'C.UTF-8'):
                with self.subTest(line=line, lang=lang):
                    self.assert_new_key_is_written_and_exported(*self.run_settle(
                        line + b'\n' + self.IP_LINE, profile=True, lang=lang))
        # Not a placeholder, or not certainly one: the line stays.
        for line in (b'TURN_HMAC_KEY=zq-real-key # cl\xe9', b'TURN_HMAC_KEY=REPLACE_ME$X # cl\xe9',
                     b'export TURN_HMAC_KEY=REPLACE_ME # cl\xe9',
                     b'TURN_HMAC_KEY=REPLACE_ME # old\nexport TURN_HMAC_KEY=zq-real-key # cl\xe9',
                     # An open quote runs on: replacing one line of two would break .env.
                     b'TURN_HMAC_KEY="REPLACE_ME # cl\xe9\nzq-second-line"'):
            for lang in ('C', 'C.UTF-8'):
                with self.subTest(kept=line, lang=lang):
                    text = b'X=\n' + line + b'\n' + self.IP_LINE
                    env_file, code, output, _ = self.run_settle(text, profile=True, lang=lang)
                    self.assertEqual(code, 0, self.said(output))
                    self.assertTrue(env_file.read_bytes() == text, '.env was changed')
                    self.assertNotIn('Wrote', self.said(output))

    def test_a_stop_names_the_number_of_a_line_with_an_odd_byte(self):
        text = self.BASE.encode() + b'WABI_TURN_ENABLED=tr\xe9e\n'
        for lang in ('C', 'C.UTF-8'):
            with self.subTest(lang=lang):
                env_file, code, output, _ = self.run_settle(text, profile=True, lang=lang)
                self.assertEqual(code, 1, output)
                self.assertIn('WABI_TURN_ENABLED in .env is not true or false (line 3)', output)
                self.assertEqual(env_file.read_bytes(), text)

    # Checks before it writes (f3c-launch-relay-checks-before-it-writes).
    PAUSED_LINES = ('WABI_TURN_ENABLED', 'WABI_TURN_URI', 'LAUNCH_CALL_RELAY_SWITCH')

    def test_paused_switch_with_missing_or_refused_uri_stays_off(self):
        cases = {
            'missing': '',
            'refused': 'WABI_TURN_URI=turn:203.0.113.7:3478?transport=udp\n',
        }
        for name, uri_line in cases.items():
            with self.subTest(uri=name):
                text = (self.BASE + 'WABI_TURN_ENABLED=false\n' + uri_line
                        + 'LAUNCH_CALL_RELAY_SWITCH=paused\n')
                env_file, code, output, exports = self.run_settle(text, profile=True)
                self.assertEqual(code, 0, output)
                self.assertEqual(env_file.read_bytes(), text.encode(), output)
                self.assertIn('Call relay: off', output)
                self.assertIn('paused its own relay switch earlier', output)
                for line in self.PAUSED_LINES:
                    self.assertIn(line, output)
                self.assertNotIn('Call relay: on', output)
                launch_lines = '\n'.join(l for l in output.splitlines() if l.startswith('[launch]'))
                self.assertNotIn('transport=udp', launch_lines)
                self.assertEqual(exports['WABI_TURN_ENABLED'], 'false')

    def test_following_the_paused_advice_switches_the_relay_on(self):
        # Second reader #1: the advice printed on the paused path works.
        text = self.BASE + 'WABI_TURN_ENABLED=false\nLAUNCH_CALL_RELAY_SWITCH=paused\n'
        env_file, code, output, _ = self.run_settle(text, profile=True)
        self.assertEqual(code, 0, output)
        kept = [line for line in env_file.read_text().splitlines(keepends=True)
                if not line.startswith(tuple(f'{name}=' for name in self.PAUSED_LINES))]
        self.assertIn('TURN_HMAC_KEY=k1\n', kept)
        self.assertIn('TURN_EXTERNAL_IP=203.0.113.7\n', kept)
        env_file.write_text(''.join(kept))
        _, code, output, _ = self.run_settle('', profile=True, env_file=env_file)
        self.assertEqual(code, 0, output)
        values = self.file_values(env_file)
        self.assertEqual(values.get('WABI_TURN_ENABLED'), 'true')
        self.assertEqual(values.get('WABI_TURN_URI'), 'turn:203.0.113.7:3478')
        self.assertIn('Call relay: on', output)

    def test_all_zero_ipv6_external_ip_keeps_relay_off(self):
        for address in ('0::', '0:0:0:0:0:0:0:0', '::0'):
            with self.subTest(address=address):
                text = f'TURN_HMAC_KEY=k1\nTURN_EXTERNAL_IP={address}\n'
                env_file, code, output, _ = self.run_settle(text, profile=True)
                self.assertEqual(code, 0, output)
                written = env_file.read_text()
                self.assertNotRegex(written, r'(?m)^WABI_TURN_ENABLED=')
                self.assertNotRegex(written, r'(?m)^WABI_TURN_URI=')
                self.assertIn('not an address other devices can reach', output)

    def test_script_made_uri_that_fails_keeps_relay_off(self):
        stub = "turn_relay_host_from_external_ip() { echo 'bad host'; }"
        text = self.BASE
        env_file, code, output, _ = self.run_settle(text, profile=True, extra=stub)
        self.assertEqual(code, 0, output)
        written = env_file.read_text()
        for name in self.PAUSED_LINES:
            self.assertNotRegex(written, r'(?m)^' + name + '=')
        self.assertEqual(written, text)
        self.assertIn('Call relay: off', output)
        self.assertIn('could not build a relay address from TURN_EXTERNAL_IP', output)

    def test_relay_stop_writes_nothing(self):
        text = ('TURN_HMAC_KEY=\nTURN_EXTERNAL_IP=203.0.113.7\n'
                'WABI_TURN_ENABLED=true\nWABI_TURN_URI=turn:u@h\n')
        env_file, code, output, _ = self.run_settle(text, profile=True)
        self.assertEqual(code, 1, output)
        self.assertEqual(env_file.read_bytes(), text.encode(), output)

    def test_fresh_path_with_uncertain_secret_stays_off(self):
        text = 'COTURN_KEY=\nTURN_HMAC_KEY=${COTURN_KEY}\nTURN_EXTERNAL_IP=203.0.113.7\n'
        env_file, code, output, _ = self.run_settle(text, profile=True)
        self.assertEqual(code, 0, output)
        self.assertEqual(env_file.read_bytes(), text.encode(), output)
        self.assertIn('Call relay: off', output)
        self.assertIn('cannot read the relay secret in .env for sure', output)

    def uri_passes_the_check(self, uri: str) -> bool:
        functions = '\n'.join(self.relay_rules_text(name) for name in
                              ('_call_relay_ipv4_ok', '_call_relay_ipv6_groups', '_call_relay_ipv6_ok', 'call_relay_uri_ok'))
        result = subprocess.run(['bash', '-c', functions + '\ncall_relay_uri_ok "$1"', 'check', uri],
                                capture_output=True, text=True)
        return result.returncode == 0

    def test_every_partial_write_is_accepted_by_the_server(self):
        # A run that stops after any one write still leaves .env the server starts with.
        cases = {
            'fresh': 'TURN_EXTERNAL_IP=203.0.113.7\n',
            'paused': ('TURN_EXTERNAL_IP=203.0.113.7\nWABI_TURN_ENABLED=false\n'
                       'WABI_TURN_URI=turn:203.0.113.7:3478\nLAUNCH_CALL_RELAY_SWITCH=paused\n'),
        }
        for name, text in cases.items():
            env_file, code, output, _ = self.run_settle(text, profile=True)
            self.assertEqual(code, 0, output)
            self.assertEqual(self.file_values(env_file).get('WABI_TURN_ENABLED'), 'true', output)
            calls = env_file.read_text().count('\n')  # an upper bound on the writes
            checked = 0
            for k in range(1, calls + 1):
                wrap = ('eval "original_$(declare -f upsert_env_file_key)"\n'
                        'RELAY_TEST_CALLS=0\n'
                        'upsert_env_file_key() {\n'
                        '  original_upsert_env_file_key "$@"\n'
                        '  RELAY_TEST_CALLS=$((RELAY_TEST_CALLS + 1))\n'
                        f'  if (( RELAY_TEST_CALLS >= {k} )); then exit 0; fi\n'
                        '}')
                with self.subTest(path=name, k=k):
                    env_file, _, output, _ = self.run_settle(text, profile=True, extra=wrap)
                    values = self.file_values(env_file)
                    if values.get('WABI_TURN_ENABLED') == 'true':
                        checked += 1
                        self.assertTrue(self.uri_passes_the_check(values.get('WABI_TURN_URI', '')),
                                        env_file.read_text())
                        self.assertNotEqual(values.get('TURN_HMAC_KEY', ''), '', env_file.read_text())
            self.assertGreater(checked, 0)

    # 13
    def test_no_relay_without_coturn_changes_nothing(self):
        text = 'TURN_HMAC_KEY=k1\nTURN_EXTERNAL_IP=203.0.113.7\n'
        env_file, code, output, _ = self.run_settle(text, profile=False)
        self.assertEqual(code, 0, output)
        self.assertEqual(env_file.read_bytes(), text.encode())
        self.assertIn('Call relay: off', output)
        self.assertIn('may not connect', output)

    # Text checks
    def test_generated_env_uses_the_shared_secret_name(self):
        heredoc = re.search(r'cat > "\$ENV_FILE" <<EOF\n(.*?)\nEOF\n', launch_text(), re.S)
        self.assertIsNotNone(heredoc)
        body = heredoc.group(1)
        self.assertIn('TURN_HMAC_KEY=$turn_secret', body)
        self.assertNotIn('TURN_SHARED_SECRET=', body)
        self.assertNotIn('TURN_CREDENTIAL_TTL_SECONDS', body)

    def test_validate_security_config_does_not_check_the_unread_name(self):
        self.assertNotIn('TURN_SHARED_SECRET', function_text('validate_security_config'))
        self.assertIn('TURN_HMAC_KEY', function_text('validate_security_config'))

    def test_settle_runs_after_env_source_and_before_compose(self):
        lines = list(top_level_lines(launch_text()))
        def first(pattern):
            for index, line in lines:
                if re.search(pattern, line):
                    return index
            self.fail(f'no top-level line matches {pattern}')
        settle = first(r'^settle_call_relay_env\s*$')
        self.assertLess(first(r'source "\$ENV_FILE"'), settle)
        self.assertLess(settle, first(r'^validate_security_config\s*$'))
        self.assertLess(settle, first(r'\bup -d\b'))
        # It checks every relay value before .env is written by anything.
        self.assertLess(settle, first(r'^upsert_env_file_key "\$ENV_FILE"'))
        self.assertLess(settle, first(r'^\s+upsert_env_file_key "\$ENV_FILE"'))
        self.assertNotIn('exit 0', function_text('settle_call_relay_env'))

    def test_no_will_not_connect_wording(self):
        self.assertNotIn('will not connect', launch_text())

    def test_launch_sh_parses(self):
        # launch.sh sources the library at its top, so a broken library breaks
        # launch.sh before any of its own code runs. Parse both.
        for script in (LAUNCH, CALL_RELAY_LIB):
            with self.subTest(script=script.name):
                result = subprocess.run(['bash', '-n', str(script)], capture_output=True, text=True)
                self.assertEqual(result.returncode, 0, result.stderr)

    # Name guards
    def test_names_match_server_and_coturn(self):
        config = CONFIG_RS.read_text()
        for name in ['WABI_TURN_ENABLED', 'WABI_TURN_URI', 'WABI_TURN_SECRET', 'TURN_HMAC_KEY']:
            self.assertIn(f'lookup("{name}")', config)
        self.assertIn('TURN_HMAC_KEY=${TURN_HMAC_KEY', COMPOSE.read_text())
        self.assertIn('static-auth-secret=${TURN_HMAC_KEY}', TEMPLATE.read_text())


WINDOWS = ROOT / 'scripts' / 'setup-forWindows.ps1'


class LaunchShEnvErrorTest(unittest.TestCase):
    """launch.sh runs .env in bash. When bash cannot run a line, the script names
    the line by its number only: bash's own message can show the value.

    These tests run the real launch.sh in a temporary install, with a stand-in
    docker. Every .env here stops the script at the step that reads .env or just
    after it, so nothing is started. They cannot prove older or translated bash.
    """

    SECRET = 'zq-secret-word'
    BYTE_ORDER_MARK = b'\xef\xbb\xbf'

    def run_launch(self, env_text: bytes):
        """Return (exit code, stdout, stderr) of launch.sh with this .env."""
        root = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(lambda: subprocess.run(['rm', '-rf', str(root)]))
        shutil.copytree(ROOT / 'scripts' / 'lib', root / 'scripts' / 'lib')
        shutil.copy(ROOT / 'scripts' / 'launch.sh', root / 'scripts' / 'launch.sh')
        shutil.copy(COMPOSE, root / 'docker-compose.yml')
        (root / 'frontend').mkdir()
        (root / 'frontend' / '.env').write_text('X=1\n')
        (root / '.env').write_bytes(env_text)
        (root / 'bin').mkdir()
        (root / 'bin' / 'docker').write_text('#!/usr/bin/env bash\nexit 0\n')
        (root / 'bin' / 'docker').chmod(0o755)
        env = shell_environment(drop=('WABI_', 'USE_', 'COMPOSE_', 'PROFILE_', 'ZQ_'))
        env['PATH'] = f'{root / "bin"}{os.pathsep}{env.get("PATH", "")}'
        env['WABI_CONTAINER_RUNTIME'] = 'docker'
        # Into files, so that only launch.sh itself is waited for.
        with open(root / 'stdout', 'wb') as stdout, open(root / 'stderr', 'wb') as stderr:
            result = subprocess.run(['bash', str(root / 'scripts' / 'launch.sh')], stdout=stdout, stderr=stderr,
                                    cwd=str(root), env=env, stdin=subprocess.DEVNULL, timeout=60)
        self.assertEqual((root / '.env').read_bytes(), env_text, '.env was changed')
        return (result.returncode, (root / 'stdout').read_text(errors='replace'),
                (root / 'stderr').read_text(errors='replace'))

    def assert_named_by_number_only(self, stderr: str, *numbers: int):
        self.assertTrue(self.SECRET not in stderr, 'the output shows the value of a .env line')
        self.assertEqual(re.findall(r'bash cannot run line (\S*) of \.env\.', stderr), [str(n) for n in numbers], stderr)

    def test_a_line_bash_cannot_run_is_named_by_number_only(self):
        secret = self.SECRET.encode()
        first = b'JWT_SECRET=zq-jwt-value\n'
        cases = [
            # (what is wrong, .env, line, the exit code launch.sh has always had)
            ('a space after =', first + b'TURN_HMAC_KEY= ' + secret + b'\n', 2, 127),
            ('a byte-order mark', self.BYTE_ORDER_MARK + b'JWT_SECRET=' + secret + b'\nX=1\n', 1, 127),
            ('an unset variable', first + b'TURN_HMAC_KEY=${ZQ_NOT_SET}' + secret + b'\n', 2, 1),
            ('a syntax error', first + b'TURN_HMAC_KEY=(' + secret + b')(x\n', 2, 2),
            ('a value over two lines', first + b'X=1\nTURN_HMAC_KEY= "zq\n' + secret + b'"\n', 3, 127),
            # bash's messages about these two run over two lines themselves.
            ('an export of two lines', first + b'export TURN_HMAC_KEY= "zq\n' + secret + b' x"\n', 2, 1),
            ('an unset variable and words over two lines',
             first + b'TURN_HMAC_KEY=${ZQ_NOT_SET:?zq\n' + secret + b' x}\n', 3, 1),
        ]
        for name, text, number, expected in cases:
            with self.subTest(case=name):
                code, stdout, stderr = self.run_launch(text)
                self.assertTrue(self.SECRET not in stdout, 'the output shows the value of a .env line')
                self.assert_named_by_number_only(stderr, number)
                self.assertEqual(code, expected, stderr)
                self.assertIn('Write it as KEY=value', stderr)
                self.assertEqual('byte-order mark' in stderr, name == 'a byte-order mark', stderr)

    def test_each_line_bash_cannot_run_is_named(self):
        # The first line fails without stopping the script; the last one stops it.
        secret = self.SECRET.encode()
        code, _, stderr = self.run_launch(
            b'export A=$(zq-missing-command ' + secret + b'; zq-missing-command ' + secret + b')\n'
            b'X=1\nB= ' + secret + b'\n')
        self.assert_named_by_number_only(stderr, 1, 3)
        self.assertEqual(code, 127, stderr)

    def test_what_a_line_prints_itself_is_still_shown(self):
        code, _, stderr = self.run_launch(b'A=$(echo zq-note-one >&2; echo zq-note-two >&2)\nB= x\n')
        self.assertEqual(stderr.splitlines()[:2], ['zq-note-one', 'zq-note-two'])
        self.assert_named_by_number_only(stderr, 2)
        self.assertEqual(code, 127)

    def test_a_name_bash_keeps_for_itself_is_said(self):
        # UID=1000 is common beside a compose file, and no quoting helps there.
        code, _, stderr = self.run_launch(b'X=1\nUID=1000\n')
        self.assert_named_by_number_only(stderr, 2)
        self.assertIn('bash does not let a script set UID', stderr)
        self.assertEqual(code, 1)

    def test_a_program_a_line_leaves_running_does_not_hold_the_script(self):
        started = time.monotonic()
        code, _, stderr = self.run_launch(b'sleep 20 &\nB= x\n')
        self.assertLess(time.monotonic() - started, 15, 'launch.sh waited for the program to end')
        self.assert_named_by_number_only(stderr, 2)
        self.assertEqual(code, 127)

    def test_a_line_that_ran_with_a_warning_is_not_said_to_stop_the_script(self):
        # A locale this machine does not have only makes bash warn. The last line
        # stops launch.sh just after .env is read.
        said = '[launch] bash gave a warning about line {} of .env, but it ran the line.'
        stop = 'Invalid WABI_RUNTIME: zq-runtime (expected rust)'
        for name, line, number in (('one line', b'LC_ALL=zq_ZQ.UTF-8', 2),
                                   ('two lines', b'LC_ALL="zq\n' + self.SECRET.encode() + b'"', 3)):
            with self.subTest(value=name):
                code, stdout, stderr = self.run_launch(b'X=1\n' + line + b'\nWABI_RUNTIME=zq-runtime\n')
                before = stderr.split(stop)[0]
                self.assertTrue(self.SECRET not in stdout + before, 'the output shows the value of a .env line')
                self.assertNotIn('bash cannot run line', stderr)
                self.assertNotIn('run again', before)
                self.assertEqual(stderr.count(said.format(number)), 1, before)
                self.assertIn(stop, stderr)
                self.assertEqual(code, 1)

    def test_a_warning_does_not_hide_an_error_on_the_same_line(self):
        code, _, stderr = self.run_launch(b'X=1\nLC_ALL=zq_ZQ.UTF-8; B= ' + self.SECRET.encode() + b'\n')
        self.assertIn('bash gave a warning about line 2 of .env', stderr)
        self.assert_named_by_number_only(stderr, 2)
        self.assertEqual(code, 127)

    def test_errors_after_env_is_read_are_shown_as_before(self):
        code, _, stderr = self.run_launch(b'X=1\nWABI_RUNTIME=zq-runtime\n')
        self.assertEqual(stderr, '[launch] Invalid WABI_RUNTIME: zq-runtime (expected rust)\n')
        self.assertEqual(code, 1)


class CallRelayLibraryTest(unittest.TestCase):
    """The relay rules live in scripts/lib/call-relay.sh (f3c-launch-relay-rules-in-one-file).

    launch.sh and deploy-clean.sh read them from there, so the two scripts
    cannot disagree about what a relay line means.
    """

    def verdict(self, env_text: str, turn_hmac_in_shell: str | None = None, shell: dict | None = None):
        """Run call_relay_verdict against a temporary .env; return its answers.

        turn_hmac_in_shell and shell are what the caller's shell sets: Compose
        takes coturn's values from there before .env.
        """
        directory = tempfile.mkdtemp()
        self.addCleanup(lambda: subprocess.run(['rm', '-rf', directory]))
        env_file = pathlib.Path(directory) / '.env'
        env_file.write_bytes(env_text.encode())
        before = env_file.read_bytes()
        before_mtime = env_file.stat().st_mtime_ns
        script = '\n'.join([
            'set -euo pipefail',
            f'source {str(CALL_RELAY_LIB)!r}',
            f'ENV_FILE={str(env_file)!r}',
            'call_relay_verdict "$ENV_FILE"',
            'printf "STATE=%s\\n" "$CALL_RELAY_STATE"',
            'printf "REASON=%s\\n" "$CALL_RELAY_REASON"',
            'printf "WHERE=%s\\n" "$CALL_RELAY_WHERE"',
            'printf "COTURN=%s\\n" "$CALL_RELAY_COTURN"',
            'printf "SECRET=%s\\n" "$CALL_RELAY_COTURN_SECRET"',
        ])
        env = {**shell_environment(), **(shell or {})}
        if turn_hmac_in_shell is not None:
            env['TURN_HMAC_KEY'] = turn_hmac_in_shell
        result = subprocess.run(['bash', '-c', script], capture_output=True, text=True, env=env)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        answers = dict(re.findall(r'^(STATE|REASON|WHERE|COTURN|SECRET)=(.*)$', result.stdout, re.M))
        self.assertEqual(env_file.read_bytes(), before, 'the verdict wrote to .env')
        self.assertEqual(env_file.stat().st_mtime_ns, before_mtime, 'the verdict touched .env')
        return answers

    def test_relay_rules_live_in_one_file(self):
        library = library_text()
        for name in ('call_relay_read', 'call_relay_uri_ok', 'call_relay_where',
                     'call_relay_verdict', 'turn_relay_host_from_external_ip'):
            self.assertRegex(library, r'(?m)^' + name + r'\(\) \{', name)
        # So that an empty answer below means none of these is there.
        self.assertEqual(
            relay_rules_defined_in('call_relay_uri_ok() {\n  _call_relay_ipv6_ok() {\n'
                                   '  _call_relay_read() {\n  _relay_where() {\n  _relay_decide() {\n'),
            ['_call_relay_ipv6_ok', '_call_relay_read', '_relay_where', 'call_relay_uri_ok'])
        self.assertEqual(relay_rules_defined_in(launch_text()), [],
                         'relay rules are still defined in scripts/launch.sh')
        # launch.sh sources the library after container-runtime.sh, and stops
        # with plain words when it is missing, before anything writes.
        self.assertIn('source "$ROOT_DIR/scripts/lib/call-relay.sh"', launch_text())
        self.assertIn('scripts/lib/call-relay.sh is missing', launch_text())
        launcher = subprocess.run(['bash', '-n', str(CALL_RELAY_LIB)], capture_output=True, text=True)
        self.assertEqual(launcher.returncode, 0, launcher.stderr)
        # The record says the library writes nothing; the one step that writes
        # .env stays in launch.sh, with the step that starts coturn.
        for writer in ('upsert_env_file_key', 'call_relay_commit', 'call_relay_write'):
            self.assertNotIn(writer, library, f'{writer} writes .env, and the library must not')
        self.assertNotRegex(library, r'>\s*"\$|>>\s*"\$|tee\s', 'the library writes a file')

    def test_a_nested_copy_of_a_rule_is_noticed(self):
        # The copies launch.sh once held were nested in settle_call_relay_env
        # and had other names than the library's functions.
        start = 'settle_call_relay_env() {\n'
        self.assertEqual(launch_text().count(start), 1)
        for name in ('_relay_read', '_relay_uri_where', 'call_relay_compare', '_call_relay_ipv4_ok'):
            with self.subTest(name=name):
                copied = launch_text().replace(start, start + f'  {name}() {{\n    return 0\n  }}\n')
                self.assertEqual(relay_rules_defined_in(copied), [name])

    def test_launch_stops_before_writing_when_the_library_is_missing(self):
        """A copied-out launch.sh without the library says so and changes nothing."""
        root = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(lambda: subprocess.run(['rm', '-rf', str(root)]))
        (root / 'scripts' / 'lib').mkdir(parents=True)
        shutil.copy(ROOT / 'scripts' / 'lib' / 'container-runtime.sh',
                    root / 'scripts' / 'lib' / 'container-runtime.sh')
        shutil.copy(ROOT / 'scripts' / 'launch.sh', root / 'scripts' / 'launch.sh')
        env_text = 'TURN_HMAC_KEY=k1\nTURN_EXTERNAL_IP=203.0.113.7\n'
        (root / '.env').write_text(env_text)
        before = (root / '.env').read_bytes()

        result = subprocess.run(['bash', str(root / 'scripts' / 'launch.sh')],
                                capture_output=True, text=True, cwd=str(root),
                                stdin=subprocess.DEVNULL, timeout=60)

        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn('scripts/lib/call-relay.sh is missing', result.stderr)
        self.assertIn('git pull', result.stderr)
        self.assertEqual((root / '.env').read_bytes(), before, '.env changed')

    def test_verdict_writes_nothing_and_says_whether_coturn_serves_it(self):
        cases = {
            'on with the same secret and the URI here': (
                'WABI_TURN_ENABLED=true\nWABI_TURN_URI=turn:203.0.113.7:3478\n'
                'TURN_HMAC_KEY=k1\nTURN_EXTERNAL_IP=203.0.113.7\n',
                {'STATE': 'on', 'COTURN': 'use', 'WHERE': 'here'}),
            'on with WABI_TURN_SECRET differing': (
                'WABI_TURN_ENABLED=true\nWABI_TURN_URI=turn:203.0.113.7:3478\n'
                'TURN_HMAC_KEY=k1\nWABI_TURN_SECRET=zq-other\nTURN_EXTERNAL_IP=203.0.113.7\n',
                {'STATE': 'on', 'COTURN': 'skip'}),
            'on with the URI naming another address': (
                'WABI_TURN_ENABLED=true\nWABI_TURN_URI=turns:198.51.100.4:443\n'
                'TURN_HMAC_KEY=k1\nTURN_EXTERNAL_IP=203.0.113.7\n',
                {'STATE': 'on', 'COTURN': 'skip', 'WHERE': 'elsewhere'}),
            # A host name is the operator's own name for this machine in the
            # common case the guide sets up, so it counts as here (the record
            # for f3c-launch-relay-rules-in-one-file says use).
            'on with a host-name URI and the same secret': (
                'WABI_TURN_ENABLED=true\nWABI_TURN_URI=turn:relay.example.com:3478\n'
                'TURN_HMAC_KEY=k1\nTURN_EXTERNAL_IP=203.0.113.7\n',
                {'STATE': 'on', 'COTURN': 'use', 'WHERE': 'unknown'}),
            'a switch with a trailing comment cannot be read for sure': (
                'WABI_TURN_ENABLED=true # on\nWABI_TURN_URI=turn:203.0.113.7:3478\n'
                'TURN_HMAC_KEY=k1\nTURN_EXTERNAL_IP=203.0.113.7\n',
                {'STATE': 'uncertain', 'COTURN': 'unsure'}),
            'no switch line': (
                'TURN_HMAC_KEY=k1\nTURN_EXTERNAL_IP=203.0.113.7\n',
                {'STATE': 'off', 'COTURN': 'skip'}),
            'a switch certainly refused': (
                'WABI_TURN_ENABLED=maybe\nTURN_HMAC_KEY=k1\nTURN_EXTERNAL_IP=203.0.113.7\n',
                {'STATE': 'refused', 'COTURN': 'skip'}),
            'a URI certainly refused': (
                'WABI_TURN_ENABLED=true\nWABI_TURN_URI=turn:u@203.0.113.7\n'
                'TURN_HMAC_KEY=k1\nTURN_EXTERNAL_IP=203.0.113.7\n',
                {'STATE': 'refused', 'COTURN': 'skip'}),
            'an empty secret': (
                'WABI_TURN_ENABLED=true\nWABI_TURN_URI=turn:203.0.113.7:3478\n'
                'TURN_HMAC_KEY=\nTURN_EXTERNAL_IP=203.0.113.7\n',
                {'STATE': 'refused', 'COTURN': 'skip'}),
        }
        for name, (text, expected) in cases.items():
            with self.subTest(case=name):
                answers = self.verdict(text)
                for key, value in expected.items():
                    self.assertEqual(answers[key], value, (name, answers))

    def test_the_verdict_is_certain_only_when_it_is(self):
        key, key2 = 'made-up-key-1', 'made-up-key-2'
        secret, external = f'TURN_HMAC_KEY={key}\n', 'TURN_EXTERNAL_IP=203.0.113.7\n'
        address = 'WABI_TURN_URI=turn:203.0.113.7:3478\n'
        rest = secret + external + address
        on = 'WABI_TURN_ENABLED=true\n' + rest
        other = 'WABI_TURN_URI=turn:198.51.100.4:3478\n'
        may_differ = 'WABI_TURN_SECRET and TURN_HMAC_KEY in .env may differ'
        two_ways = 'a relay line in .env can be read more than one way'
        switch_two_ways = 'the WABI_TURN_ENABLED line in .env can be read more than one way'
        not_on = 'does not switch the relay on, however that line is read'
        shell_key = 'it is not certain to be the secret the server reads from .env'
        shell_line = 'a relay line in .env has no value of its own'
        shell_address = 'TURN_EXTERNAL_IP is set in the environment this script runs in'
        # name: (.env, shell, state, coturn, coturn's secret, words in the reason)
        cases = {
            # Two secrets, compared the ways they can be read.
            'the same secret, one with a comment': (
                on + f'WABI_TURN_SECRET={key} # same\n', {}, 'on', 'unsure', 'set', may_differ),
            'the same secret, one after export': (
                on.replace(secret, 'export ' + secret) + f'WABI_TURN_SECRET={key}\n', {},
                'on', 'unsure', 'unsure', may_differ),
            'another secret, and an exported key': (
                on.replace(secret, 'export ' + secret) + f'WABI_TURN_SECRET={key2}\n', {},
                'on', 'unsure', 'unsure', may_differ),
            'another secret': (
                on + f'WABI_TURN_SECRET={key2}\n', {}, 'on', 'skip', 'set',
                'the secret the server signs with (WABI_TURN_SECRET) differs from TURN_HMAC_KEY'),
            'the same secret': (on + f'WABI_TURN_SECRET={key}\n', {}, 'on', 'use', 'set', ''),
            # No reader keeps blanks at the end of a line that has no quotes round them.
            'the same secret, a space after the key': (
                on.replace(secret, f'TURN_HMAC_KEY={key} \n') + f'WABI_TURN_SECRET={key}\n', {},
                'on', 'use', 'set', ''),
            'the same secret, a space after it': (
                on + f'WABI_TURN_SECRET={key} \n', {}, 'on', 'use', 'set', ''),
            'a space inside the quotes of one, a bare space after the other': (
                on.replace(secret, f'TURN_HMAC_KEY={key} \n') + f'WABI_TURN_SECRET="{key} "\n', {},
                'on', 'skip', 'set', 'differs from TURN_HMAC_KEY'),
            'a key with a comment': (
                on.replace(secret, f'TURN_HMAC_KEY={key} # mine\n'), {}, 'on', 'unsure', 'set',
                'coturn and the server may read the TURN_HMAC_KEY line in .env differently'),
            'an exported secret': (
                on + f'export WABI_TURN_SECRET={key2}\n', {}, 'uncertain', 'unsure', 'set', two_ways),
            'an exported empty secret': (
                on + 'export WABI_TURN_SECRET=\n', {}, 'uncertain', 'unsure', 'set', two_ways),
            'an address with a comment': (
                on.replace(address, address.strip() + ' # home\n'), {}, 'uncertain', 'unsure', 'set', two_ways),
            'the server secret and no key': (
                on.replace(secret, '') + f'WABI_TURN_SECRET={key}\n', {}, 'on', 'skip', 'missing',
                'TURN_HMAC_KEY, the secret coturn reads, is not set'),
            'the server secret and an empty key': (
                on.replace(secret, 'TURN_HMAC_KEY=\n') + f'WABI_TURN_SECRET={key}\n', {}, 'on', 'skip', 'empty',
                'TURN_HMAC_KEY, the secret coturn reads, is not set'),
            # A switch line that is not plain but can only mean off.
            'off with Windows line ends': (
                ('WABI_TURN_ENABLED=false\n' + rest).replace('\n', '\r\n'), {}, 'off', 'skip', 'unsure', not_on),
            'off and a comment that says true': (
                rest + 'WABI_TURN_ENABLED=false # was: true\n', {}, 'off', 'skip', 'set', not_on),
            'off, indented': (rest + '  WABI_TURN_ENABLED=0\n', {}, 'off', 'skip', 'set', not_on),
            'off with a colon and quotes': (
                rest + 'WABI_TURN_ENABLED: "False"  # x\n', {}, 'off', 'skip', 'set', not_on),
            # Lines the relay can be on with, or that the server refuses.
            'on and a comment that says false': (
                rest + 'WABI_TURN_ENABLED=true # was: false\n', {}, 'uncertain', 'unsure', 'set', switch_two_ways),
            'on and a comment that says =0': (
                rest + 'WABI_TURN_ENABLED=true # =0\n', {}, 'uncertain', 'unsure', 'set', switch_two_ways),
            'on, then an indented off': (
                rest + 'WABI_TURN_ENABLED=true\n WABI_TURN_ENABLED=false\n', {},
                'uncertain', 'unsure', 'set', switch_two_ways),
            'off, a tab, then a comment': (
                rest + 'WABI_TURN_ENABLED=false\t# x\n', {}, 'uncertain', 'unsure', 'set', switch_two_ways),
            'off with a comment inside the quotes': (
                rest + 'WABI_TURN_ENABLED="false # x"\r\n', {}, 'uncertain', 'unsure', 'set', switch_two_ways),
            # A relay line inside another key's quoted value is text to Compose.
            'on, and an old switch inside a note': (
                on + "NOTE='old settings:\nWABI_TURN_ENABLED=false\nend'\n", {},
                'uncertain', 'unsure', 'set', switch_two_ways),
            'on, and another address of this machine inside a note': (
                on + 'NOTE="before the move:\nTURN_EXTERNAL_IP=198.51.100.4\nend"\n', {}, 'on', 'use', 'set', ''),
            'two equal secrets, and an old key inside a note': (
                on + f'WABI_TURN_SECRET={key}\nNOTE="a\nTURN_HMAC_KEY={key2}\nb"\n', {},
                'on', 'unsure', 'unsure', may_differ),
            'off, and a note over several lines': (
                rest + 'WABI_TURN_ENABLED=false\nNOTE="a\nb"\n', {}, 'off', 'skip', 'set', 'is off in .env'),
            # Coturn gets the shell's TURN_HMAC_KEY first; the server reads .env.
            'the server secret from the shell too': (
                on.replace(secret, '') + f'WABI_TURN_SECRET={key}\n', {'TURN_HMAC_KEY': key}, 'on', 'use', 'set', ''),
            'the same key in the shell': (on, {'TURN_HMAC_KEY': key}, 'on', 'use', 'set', ''),
            'another key in the shell': (on, {'TURN_HMAC_KEY': key2}, 'on', 'unsure', 'set', shell_key),
            'a key with a comment, and in the shell': (
                on.replace(secret, f'TURN_HMAC_KEY={key} # mine\n'), {'TURN_HMAC_KEY': key},
                'on', 'unsure', 'set', shell_key),
            'another secret and the same key in the shell': (
                on + f'WABI_TURN_SECRET={key2}\n', {'TURN_HMAC_KEY': key}, 'on', 'skip', 'set', 'differs from'),
            'a key set to nothing in the shell': (
                on, {'TURN_HMAC_KEY': ''}, 'on', 'skip', 'shell_empty',
                'TURN_HMAC_KEY is set to nothing in the environment this script runs in'),
            'a key of spaces in the shell': (
                on, {'TURN_HMAC_KEY': '  '}, 'on', 'skip', 'shell_empty', 'is set to nothing in the environment'),
            'a shell key and no line': (
                on.replace(secret, ''), {'TURN_HMAC_KEY': key}, 'refused', 'skip', 'set', 'is empty'),
            'off and another key in the shell': (
                secret + external, {'TURN_HMAC_KEY': key2}, 'off', 'skip', 'set', 'WABI_TURN_ENABLED is off in .env.'),
            'refused and another key in the shell': (
                'WABI_TURN_ENABLED=maybe\n' + rest, {'TURN_HMAC_KEY': key2}, 'refused', 'skip', 'set', 'not true or false'),
            # Coturn gets the shell's TURN_EXTERNAL_IP first too.
            'the relay address in the shell': (
                on.replace(address, other), {'TURN_EXTERNAL_IP': '198.51.100.4'}, 'on', 'use', 'set', ''),
            'the relay address in .env, another in the shell': (
                on, {'TURN_EXTERNAL_IP': '198.51.100.4'}, 'on', 'unsure', 'set', shell_address),
            'another address in the shell and none in .env': (
                on.replace(external, ''), {'TURN_EXTERNAL_IP': '198.51.100.4'}, 'on', 'unsure', 'set', shell_address),
            'an address set to nothing in the shell': (
                on.replace(address, other), {'TURN_EXTERNAL_IP': ''}, 'on', 'unsure', 'set', shell_address),
            'another address in .env and in the shell': (
                on.replace(address, other), {'TURN_EXTERNAL_IP': '192.0.2.5'}, 'on', 'skip', 'set',
                'taken to be on another machine'),
            'another address in .env': (
                on.replace(address, other), {}, 'on', 'skip', 'set',
                'a public address that is not TURN_EXTERNAL_IP, so the relay is taken to be on another machine'),
            'an address that may be this machine': (
                on.replace(address, 'WABI_TURN_URI=turn:100.64.0.1:3478\n'), {}, 'on', 'unsure', 'set',
                '.env does not say whether it is this machine too'),
            'no address to compare with': (on.replace(external, ''), {}, 'on', 'use', 'set', ''),
            # A bare name: Compose fills it in from the shell.
            'a bare switch, on in the shell': (
                rest + 'WABI_TURN_ENABLED\n', {'WABI_TURN_ENABLED': 'true'}, 'uncertain', 'unsure', 'set', shell_line),
            'off, then a bare switch, on in the shell': (
                rest + 'WABI_TURN_ENABLED=false\nexport WABI_TURN_ENABLED\r\n', {'WABI_TURN_ENABLED': 'true'},
                'uncertain', 'unsure', 'set', shell_line),
            'a bare secret, set in the shell': (
                on + 'WABI_TURN_SECRET\n', {'WABI_TURN_SECRET': key2}, 'uncertain', 'unsure', 'set', shell_line),
            'a bare address, set in the shell': (
                on.replace(address, 'WABI_TURN_URI\n'), {'WABI_TURN_URI': 'turn:203.0.113.7:3478'},
                'uncertain', 'unsure', 'set', shell_line),
            'a bare key, set in the shell': (
                on.replace(secret, 'TURN_HMAC_KEY\n'), {'TURN_HMAC_KEY': key}, 'uncertain', 'unsure', 'set', shell_line),
            # The server reads those lines only when the switch is on.
            'off, and a bare key, set in the shell': (
                'WABI_TURN_ENABLED=false\nTURN_HMAC_KEY\n' + external + address, {'TURN_HMAC_KEY': key2},
                'off', 'skip', 'set', 'WABI_TURN_ENABLED is off in .env.'),
            'no switch, a bare address and a bare secret, set in the shell': (
                secret + external + 'WABI_TURN_URI\nWABI_TURN_SECRET\n',
                {'WABI_TURN_URI': 'turn:203.0.113.7:3478', 'WABI_TURN_SECRET': key2},
                'off', 'skip', 'set', 'WABI_TURN_ENABLED is off in .env.'),
            'refused, and a bare key, set in the shell': (
                'WABI_TURN_ENABLED=maybe\nTURN_HMAC_KEY\n' + external + address, {'TURN_HMAC_KEY': key2},
                'refused', 'skip', 'set', 'not true or false'),
            'a bare switch and nothing in the shell': (
                rest + 'WABI_TURN_ENABLED\n', {}, 'off', 'skip', 'set', 'WABI_TURN_ENABLED is off in .env.'),
            'a plain switch, another in the shell': (
                rest + 'WABI_TURN_ENABLED=false\n', {'WABI_TURN_ENABLED': 'true'}, 'off', 'skip', 'set', 'is off in .env'),
        }
        for name, (text, shell, state, coturn, coturn_secret, words) in cases.items():
            with self.subTest(case=name):
                answers = self.verdict(text, shell.get('TURN_HMAC_KEY'), shell)
                reason = answers.pop('REASON')
                self.assertEqual((answers['STATE'], answers['COTURN'], answers.get('SECRET')),
                                 (state, coturn, coturn_secret), reason)
                self.assertIn(words, reason)
                self.assertNotIn('launch.sh', reason)
                for value in (key, key2, '203.0.113.7', '198.51.100.4', '192.0.2.5', '100.64.0.1'):
                    self.assertNotIn(value, reason)

    def test_the_verdict_agrees_with_compose_or_says_it_cannot_be_sure(self):
        # What the real Compose CLI gave the server and coturn for each .env and shell.
        shapes = ENV_SHAPES['shapes'] + ENV_SHAPES['shell_shapes']
        self.assertGreater(len(ENV_SHAPES['shell_shapes']), 15)
        directory = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(lambda: subprocess.run(['rm', '-rf', str(directory)]))
        lines = ['set -euo pipefail', f'source {str(CALL_RELAY_LIB)!r}', f'cd {str(directory)!r}']
        for number, shape in enumerate(shapes):
            (directory / f'{number}.env').write_bytes(shape['env'].encode('latin-1'))
            uri = shape['compose']['server'].get('WABI_TURN_URI', '').strip()
            exports = ''.join(f'export {k}={shlex.quote(v)}; ' for k, v in shape.get('shell', {}).items())
            lines.append(f'( {exports}call_relay_verdict {number}.env; uri=refused; '
                         f'! call_relay_uri_ok {shlex.quote(uri)} || uri=ok; '
                         'echo "$CALL_RELAY_STATE $CALL_RELAY_COTURN $CALL_RELAY_COTURN_SECRET $uri" )')
        for lang in ('C', 'C.UTF-8'):
            result = subprocess.run(['bash', '-c', '\n'.join(lines)], capture_output=True, text=True,
                                    env=shell_environment(lang))
            self.assertEqual((result.returncode, result.stderr), (0, ''))
            for shape, line in zip(shapes, result.stdout.splitlines(), strict=True):
                with self.subTest(shape=shape['name'], lang=lang):
                    state, coturn, coturn_secret, uri = line.split()
                    server = shape['compose']['server']
                    coturn_key = shape['compose']['coturn'].get('TURN_HMAC_KEY') or ''
                    signing_key = server.get('WABI_TURN_SECRET', server.get('TURN_HMAC_KEY', ''))
                    switch = server.get('WABI_TURN_ENABLED', 'false').strip().lower()
                    if switch in ('false', '0'):
                        compose = 'off'
                    elif switch in ('true', '1') and uri == 'ok' and signing_key.strip():
                        compose = 'on'
                    else:
                        compose = 'refused'
                    serves = compose == 'on' and signing_key == coturn_key and coturn_key.strip() != ''
                    if state != 'uncertain':
                        self.assertEqual(state, compose)
                    if coturn != 'unsure':
                        self.assertEqual(coturn, 'use' if serves else 'skip')
                    if coturn_secret != 'unsure':
                        self.assertEqual(coturn_secret == 'set', coturn_key.strip() != '')

    def test_the_verdict_never_stops_its_caller(self):
        folder = tempfile.mkdtemp()
        self.addCleanup(lambda: subprocess.run(['rm', '-rf', folder]))
        for path in (folder, f'{folder}/missing', ''):
            for shell, coturn_secret in (({}, 'missing'), ({'TURN_HMAC_KEY': ''}, 'shell_empty'),
                                         ({'TURN_HMAC_KEY': 'made-up-key-1'}, 'set')):
                with self.subTest(path='missing' if 'missing' in path else 'folder' if path else 'none', shell=shell):
                    script = '\n'.join([
                        'set -euo pipefail', f'source {str(CALL_RELAY_LIB)!r}', f'call_relay_verdict {path!r}',
                        'echo "$CALL_RELAY_STATE $CALL_RELAY_COTURN $CALL_RELAY_COTURN_SECRET"'])
                    result = subprocess.run(['bash', '-c', script], capture_output=True, text=True,
                                            env={**shell_environment(), **shell})
                    self.assertEqual((result.returncode, result.stdout, result.stderr),
                                     (0, f'off skip {coturn_secret}\n', ''))
                    self.assertEqual(os.listdir(folder), [])

    def test_the_relay_place_compares_addresses(self):
        # (relay address, TURN_EXTERNAL_IP, where the relay is)
        for relay, external, where in (
                # One address in two spellings.
                ('[2001:DB8:0:0:0:0:0:7]', '2001:db8::7', 'here'),
                ('[2001:db8::7]', '2001:0DB8:0000:0000:0000:0000:0000:0007', 'here'),
                ('[2001:db8::7]', '2001:db8::7', 'here'),
                ('203.0.113.7', '203.0.113.7/172.17.0.2', 'here'),
                # Addresses one machine can have together.
                ('[2001:db8::8]', '2001:db8::7', 'unknown'),
                ('[2001:db8:0:0:1::7]', '2001:db8::7', 'unknown'),
                ('[2001:db8::7]', '203.0.113.7', 'unknown'),
                ('[::ffff:203.0.113.7]', '203.0.113.7', 'unknown'),
                ('203.0.113.7', '2001:db8::7', 'unknown'),
                ('100.64.0.1', '203.0.113.7', 'unknown'),
                ('192.168.1.10', '203.0.113.7', 'unknown'),
                ('172.17.0.2', '203.0.113.7/172.17.0.2', 'unknown'),
                ('127.0.0.1', '203.0.113.7', 'unknown'),
                ('[::1]', '2001:db8::7', 'unknown'),
                ('[fe80::7]', '2001:db8::7', 'unknown'),
                ('relay.example.org', '203.0.113.7', 'unknown'),
                # Nothing to compare with.
                ('198.51.100.4', '192.168.1.10', 'unknown'),
                ('[2001:db8:1::7]', '', 'unknown'),
                # Two public addresses of one kind: taken to be two machines.
                ('198.51.100.4', '203.0.113.7', 'elsewhere'),
                ('[2001:db8:1::7]', '2001:db8:2::7', 'elsewhere'),
                ('[2001:db8:0:1::7]', '2001:db8::7', 'elsewhere')):
            with self.subTest(relay=relay, external=external):
                answers = self.verdict(f'WABI_TURN_ENABLED=true\nWABI_TURN_URI=turn:{relay}:3478\n'
                                       f'TURN_HMAC_KEY=k1\nTURN_EXTERNAL_IP={external}\n')
                self.assertEqual((answers['STATE'], answers['WHERE']), ('on', where), answers)
                # Only an address taken to be another machine's leaves coturn out.
                self.assertEqual(answers['COTURN'] == 'skip', where == 'elsewhere', answers)

    def test_ipv6_addresses_are_written_out_in_full(self):
        addresses = ('2001:db8::7', '2001:DB8::ABCD', '2001:db8:0:0:0:0:0:7', '2001:db8::', '::1',
                     '2001:0db8:0000:0000:0000:0000:0000:0007', '2001:db8:1:2:3:4:5::', '2001:db8::3:4:5:6:7',
                     '2001:db8:0:1::7', '2001:db8:0:0:1::', '::ffff:203.0.113.7', '2001:db8::203.0.113.255',
                     '2001:db8:1:2:3:4:192.0.2.1')
        script = '\n'.join(['set -euo pipefail', f'source {str(CALL_RELAY_LIB)!r}',
                            *(f'_call_relay_ipv6_ok {a}; _call_relay_ipv6_full {a}' for a in addresses)])
        result = subprocess.run(['bash', '-c', script], capture_output=True, text=True, env=shell_environment())
        self.assertEqual((result.returncode, result.stderr), (0, ''))
        self.assertEqual(result.stdout.splitlines(),
                         [':'.join(f'{group:x}' for group in struct.unpack('!8H', ipaddress.IPv6Address(a).packed))
                          for a in addresses])

    def test_verdict_never_repeats_a_relay_value(self):
        answers = self.verdict(
            'WABI_TURN_ENABLED=true\nWABI_TURN_URI=turn:u:zq-pass@203.0.113.7:3478\n'
            'TURN_HMAC_KEY=zq-shared-secret\nTURN_EXTERNAL_IP=203.0.113.7\n')
        self.assertEqual(answers['STATE'], 'refused', answers)
        for secret in ('zq-pass', 'zq-shared-secret'):
            self.assertNotIn(secret, answers['REASON'])

    SHAPE_KEYS = ('WABI_TURN_ENABLED', 'WABI_TURN_URI', 'WABI_TURN_SECRET', 'TURN_HMAC_KEY',
                  'TURN_EXTERNAL_IP')

    def read_shapes(self, lang: str) -> list:
        """What the library reads for each key of each shape: certain, verdict, the readings, and
        whether the server accepts the address Compose gives it."""
        directory = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(lambda: subprocess.run(['rm', '-rf', str(directory)]))
        for number, shape in enumerate(ENV_SHAPES['shapes']):
            (directory / f'{number}.env').write_bytes(shape['env'].encode('latin-1'))
            (directory / f'{number}.uri').write_text(shape['compose']['server'].get('WABI_TURN_URI', '').strip())
        script = '\n'.join([
            'set -euo pipefail',
            f'source {str(CALL_RELAY_LIB)!r}',
            f'cd {str(directory)!r}',
            f'for (( number = 0; number < {len(ENV_SHAPES["shapes"])}; number++ )); do',
            f'  for key in {" ".join(self.SHAPE_KEYS)}; do',
            '    call_relay_verdict_of "$key" "$number.env"',
            '    printf "%s\\0" "$RELAY_CERTAIN" "$RELAY_VERDICT" "$RELAY_READINGS"',
            '  done',
            '  if call_relay_uri_ok "$(cat "$number.uri")"; then printf "ok\\0"; else printf "refused\\0"; fi',
            'done',
        ])
        result = subprocess.run(['bash', '-c', script], capture_output=True, env=shell_environment(lang))
        self.assertEqual((result.returncode, result.stderr), (0, b''))
        words = result.stdout.decode('latin-1').split('\0')
        size = 3 * len(self.SHAPE_KEYS) + 1
        self.assertEqual(len(words), size * len(ENV_SHAPES['shapes']) + 1)
        answers = []
        for number in range(len(ENV_SHAPES['shapes'])):
            row = words[number * size:(number + 1) * size]
            answers.append(({key: (row[3 * i] == 'true', row[3 * i + 1],
                                   [reading.strip() for reading in row[3 * i + 2].split('\n')])
                             for i, key in enumerate(self.SHAPE_KEYS)}, row[-1]))
        return answers

    def test_the_reader_agrees_with_compose_or_says_it_cannot_be_sure(self):
        # The table holds what the real Compose CLI read; no docker is needed here.
        self.assertGreater(len(ENV_SHAPES['shapes']), 50)
        for lang in ('C', 'C.UTF-8'):
            for shape, (answers, uri) in zip(ENV_SHAPES['shapes'], self.read_shapes(lang), strict=True):
                server, coturn = shape['compose']['server'], shape['compose']['coturn']
                for key, (certain, verdict, readings) in answers.items():
                    with self.subTest(shape=shape['name'], key=key, lang=lang):
                        value = server.get(key)
                        text = (value or '').strip()
                        if key == 'WABI_TURN_ENABLED':
                            compose = {'true': 'on', '1': 'on', 'false': 'off', '0': 'off'}.get(
                                text.lower(), 'off' if value is None else 'refused')
                        elif key == 'WABI_TURN_URI':
                            compose = uri
                        elif key == 'TURN_EXTERNAL_IP':
                            compose = text.lower()
                        else:
                            compose = 'missing' if value is None else 'set' if text else 'blank'
                        said = verdict if certain else 'cannot be sure'
                        self.assertEqual(said, 'cannot be sure' if key in shape['unsure'] else compose)
                        if certain:
                            # Every value Compose gives the server or coturn is a reading.
                            for given in {text, (coturn.get(key) or '').strip()} - {''}:
                                self.assertTrue(given.encode().decode('latin-1') in readings,
                                                'Compose reads a value the script did not list')

    def test_the_reader_does_not_depend_on_the_locale(self):
        for shape, (plain, _), (utf8, _) in zip(ENV_SHAPES['shapes'], self.read_shapes('C'),
                                                self.read_shapes('C.UTF-8'), strict=True):
            with self.subTest(shape=shape['name']):
                self.assertEqual({key: answer[:2] for key, answer in utf8.items()},
                                 {key: answer[:2] for key, answer in plain.items()})

    def test_a_run_that_switches_the_relay_on_leaves_the_dot_env_bytes_and_mtime_alone(self):
        """launch.sh writes .env; the library's verdict never does."""
        directory = tempfile.mkdtemp()
        self.addCleanup(lambda: subprocess.run(['rm', '-rf', directory]))
        env_file = pathlib.Path(directory) / '.env'
        text = ('TURN_HMAC_KEY=k1\nTURN_EXTERNAL_IP=203.0.113.7\n'
                'WABI_TURN_ENABLED=true\nWABI_TURN_URI=turn:203.0.113.7:3478\n')
        env_file.write_bytes(text.encode())
        before_time = 1_700_000_000
        os.utime(env_file, (before_time, before_time))
        script = '\n'.join([
            'set -euo pipefail',
            f'source {str(CALL_RELAY_LIB)!r}',
            f'call_relay_verdict {str(env_file)!r}',
            'printf "STATE=%s COTURN=%s\\n" "$CALL_RELAY_STATE" "$CALL_RELAY_COTURN"',
        ])
        result = subprocess.run(['bash', '-c', script], capture_output=True, text=True, env=shell_environment())
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('STATE=on COTURN=use', result.stdout)
        self.assertEqual(env_file.read_bytes(), text.encode())
        self.assertEqual(env_file.stat().st_mtime, before_time, 'the verdict touched .env')

    def test_a_missing_env_file_is_off_and_says_so(self):
        script = '\n'.join([
            'set -euo pipefail',
            f'source {str(CALL_RELAY_LIB)!r}',
            'call_relay_verdict /nonexistent/.env',
            'printf "STATE=%s\\n" "$CALL_RELAY_STATE"',
            'printf "COTURN=%s\\n" "$CALL_RELAY_COTURN"',
        ])
        result = subprocess.run(['bash', '-c', script], capture_output=True, text=True, env=shell_environment())
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('STATE=off', result.stdout)
        self.assertIn('COTURN=skip', result.stdout)


class WindowsSetupCallRelayTest(unittest.TestCase):
    """Text checks on scripts/setup-forWindows.ps1.

    PowerShell is not installed in the sandbox, so these read the script only.
    They cannot prove that the address rule keeps the relay off for loopback,
    private, carrier-shared or IPv6 addresses when run, that PowerShell renders
    the here-string as intended, that compose starts coturn with the secret,
    or that a real call between two networks connects.
    """

    @staticmethod
    def script_text() -> str:
        return WINDOWS.read_text()

    def env_here_string(self) -> str:
        function = re.search(r'^function Write-WabiEnvFiles \{\n(.*?)^\}$', self.script_text(), re.M | re.S)
        self.assertIsNotNone(function, 'Write-WabiEnvFiles is not defined')
        body = re.search(r'\$envContent = @"\n(.*?)\n"@', function.group(1), re.S)
        self.assertIsNotNone(body, 'the .env here-string is missing')
        return body.group(1)

    def test_env_uses_the_names_the_server_and_coturn_read(self):
        body = self.env_here_string()
        self.assertIn('TURN_HMAC_KEY=$turnSecret', body)
        # The switch is set as one of this run's answers when the script owns it;
        # a hand-written line is never an answer and stays as written (F3).
        self.assertIn("$relayAnswers['WABI_TURN_ENABLED'] = $relayEnabledValue", self.function_body())
        self.assertNotRegex(body, r'(?m)^WABI_TURN_ENABLED=\s*$')
        for name in ['TURN_SHARED_SECRET', 'TURN_CREDENTIAL_TTL_SECONDS', 'WABI_TURN_SECRET']:
            self.assertNotIn(name, body)

    def test_relay_address_is_parsed_and_checked(self):
        text = self.script_text()
        for needle in ['[System.Net.IPAddress]::TryParse', '[System.Net.IPAddress]::IsLoopback',
                       'IsIPv6LinkLocal', 'GetAddressBytes()']:
            self.assertIn(needle, text)

    def test_uri_avoids_the_scope_trap(self):
        text = self.script_text()
        self.assertNotRegex(text, r'turn:\$\w+:')
        self.assertIn('"turn:${relayHostText}:3478"', text)
        self.assertIn('"turn:[$($relayAddress.ToString())]:3478"', text)

    def function_body(self) -> str:
        # The Caddyfile here-strings hold column-0 braces, so cut at the next function.
        text = self.script_text()
        start = text.find('\nfunction Write-WabiEnvFiles {\n')
        self.assertGreaterEqual(start, 0, 'Write-WabiEnvFiles is not defined')
        end = text.find('\nfunction ', start + 1)
        return text[start:] if end < 0 else text[start:end]

    def test_existing_relay_lines_are_read_before_env_is_written(self):
        # A value the operator wrote by hand is never changed (record, F3).
        body = self.function_body()
        read = body.find('Read-WabiEnvLines $envPath')
        self.assertGreaterEqual(read, 0, 'the existing .env is not read')
        write = body.find('Save-WabiPlannedFiles')
        self.assertGreaterEqual(write, 0, 'the files are not written')
        self.assertLess(read, write)
        self.assertNotIn('Set-Content', self.script_text())
        for name in ['WABI_TURN_ENABLED', 'WABI_TURN_URI', 'WABI_TURN_SECRET',
                     'SETUP_WINDOWS_CALL_RELAY_SWITCH', 'SETUP_WINDOWS_CALL_RELAY_URI']:
            self.assertRegex(body, r"'" + name + r"'", f'{name} is not read from the existing .env')
        self.assertIn("$relayAnswers['SETUP_WINDOWS_CALL_RELAY_SWITCH'] = $relayEnabledValue", body)
        # The switch counts as the script's own only while its line is, sign for
        # sign, what the script wrote.
        self.assertIn('Test-WabiSameText $enabledLines.Raw "WABI_TURN_ENABLED=$markSwitch"', body)
        # Relay values go in as this run's answers; only the script's own URI
        # lines can be dropped; WABI_TURN_SECRET is never written.
        self.assertIn('-Answers $envAnswers -Defaults $envDefaults -Drop $relayDrop', body)
        self.assertNotIn("$relayDrop += 'WABI_TURN_SECRET'", body)
        self.assertNotIn("$relayDrop += 'WABI_TURN_ENABLED'", body)
        self.assertNotIn('WABI_TURN_SECRET', self.env_here_string())

    def test_backup_copies_are_not_committed_or_baked_into_images(self):
        ignored = (ROOT / '.gitignore').read_text().splitlines()
        for pattern in ('.env.bak-*', 'frontend/.env.bak-*', 'Caddyfile.bak-*'):
            self.assertIn(pattern, ignored)
        self.assertIn('.env*', (ROOT / 'frontend' / '.dockerignore').read_text().splitlines())

    def test_hand_written_values_the_server_refuses_stop_the_script(self):
        text = self.script_text()
        self.assertIn('The server refuses to start unless it is true or false', text)
        self.assertIn('WABI_TURN_URI is empty or missing', text)
        self.assertIn('WABI_TURN_SECRET is empty', text)

    def test_next_steps_say_which_relay_lines_were_kept(self):
        text = self.script_text()
        self.assertIn('set by you', text)
        self.assertNotIn('If calls get slower, set WABI_TURN_ENABLED=false in .env.', text)

    def test_keys_are_not_new_on_every_run(self):
        # Text only; WindowsRerunKeysTest in test_setup_windows_behaviour.py runs the rules.
        text = self.script_text()
        self.assertNotIn('new on every run', text)
        self.assertEqual(text.count('differs from TURN_HMAC_KEY, so the bundled relay would refuse'), 2)
        self.assertEqual(text.count("differs from TURN_HMAC_KEY. If WABI_TURN_URI is this machine's bundled relay"), 1)
        names = re.search(r'\$envAnswerNames = @\((.*?)\)', text, re.S)
        self.assertIsNotNone(names, 'the list of answer names is missing')
        for name in ('JWT_SECRET', 'TURN_HMAC_KEY'):
            self.assertNotIn(name, names.group(1), f'{name} is still written on every run')
        # The relay secret is compared with the key in force character for
        # character; -ne and -cne skip characters nobody sees.
        self.assertIn('Test-WabiSameText $secretText $turnSecret', self.function_body())
        self.assertNotRegex(text, r'\$secretText -c?ne \$turnSecret')

    def test_script_is_plain_ascii(self):
        # Windows PowerShell 5.1 reads a script without a byte-order mark in the
        # system code page, so any other character could be read as something else.
        raw = WINDOWS.read_bytes()
        self.assertFalse(raw.startswith(b'\xef\xbb\xbf'), 'the script starts with a byte-order mark')
        other = sorted({number for number, line in enumerate(raw.split(b'\n'), 1)
                        if any(byte > 126 or (byte < 32 and byte not in (9, 13)) for byte in line)})
        self.assertEqual(other, [], 'lines with a character outside plain ASCII')

    def test_relay_address_must_be_written_in_plain_form(self):
        # .NET accepts 8.8.8, 134744072 and 2001:db8::1%5; coturn or the server refuse them.
        body = self.function_body()
        self.assertIn('$relayAddress.ToString() -eq $relayHostText', body)
        self.assertIn('$relayAddress.ScopeId -eq 0', body)
        self.assertIn('not written as a plain IP address', self.script_text())

    def test_next_steps_say_whether_the_relay_is_on(self):
        text = self.script_text()
        for needle in ['Call relay: on', 'Call relay: off', 'private address']:
            self.assertIn(needle, text)
        self.assertNotIn('will not connect', text)


TURN_SETUP = ROOT / 'docs' / 'deployment' / 'TURN_SETUP.md'
ENV_EXAMPLE = ROOT / '.env.example'
AUDIT_REPORT = ROOT / 'docs' / 'audits' / '2026-12-authorization-adjudication.md'
RECORD = ROOT / 'docs' / 'plans' / '2026-12-08-authorization-adjudication.md'


class CallRelayDocsTest(unittest.TestCase):
    """TURN_SETUP.md says what the setup scripts do with the call relay.

    It cannot prove that the words match what a real install does; the
    launch.sh, Windows and coturn tests above and the owner's checks cover that.
    """

    def doc(self) -> str:
        return TURN_SETUP.read_text()

    def test_has_the_script_and_peer_sections(self):
        headings = [line.lstrip('#').strip() for line in self.doc().splitlines()
                    if line.startswith('#')]
        self.assertIn('Installs made by the setup scripts', headings)
        self.assertIn('Where the relay may send traffic', headings)

    def test_old_secret_name_is_called_unread(self):
        doc = self.doc()
        self.assertIn('TURN_SHARED_SECRET', doc)
        self.assertRegex(doc, r'TURN_SHARED_SECRET[^.]*never read')

    def test_names_the_settings_ports_and_limits(self):
        doc = self.doc()
        for word in ('TURN_HMAC_KEY', 'WABI_TURN_ENABLED', 'WABI_TURN_URI',
                     'LAUNCH_CALL_RELAY_SWITCH', 'SETUP_WINDOWS_CALL_RELAY_SWITCH',
                     'TURN_ALLOWED_PEER_IPS',
                     '49160-49200', '3478', 'tunnel', 'no-tcp-relay'):
            self.assertIn(word, doc)

    def test_windows_rerun_keeps_hand_written_relay_lines(self):
        doc = ' '.join(self.doc().split())
        self.assertNotIn('The Windows script rewrites `.env` on every run.', doc)
        self.assertIn('SETUP_WINDOWS_CALL_RELAY_SWITCH', doc)
        self.assertIn('It keeps any `WABI_TURN_ENABLED`, `WABI_TURN_URI` or `WABI_TURN_SECRET` line '
                      'you set yourself, exactly as written', doc)
        self.assertIn('keeps every line of `.env` it does not own', doc)
        self.assertIn('never on Windows or under Windows PowerShell 5.1', doc)

    def test_windows_rerun_is_not_said_to_make_new_keys_every_time(self):
        # Words only; WindowsRerunKeysTest in test_setup_windows_behaviour.py runs the rules.
        doc = ' '.join(self.doc().split())
        self.assertNotIn('on every run, which signs everyone out', doc)
        self.assertNotIn('differs from the new `TURN_HMAC_KEY`', doc)
        self.assertIn('keeps a usable `JWT_SECRET` and `TURN_HMAC_KEY`', doc)
        self.assertIn('stops before writing anything when `WABI_JWT_KEY`', doc)

    def test_windows_rerun_words_match_what_the_script_does(self):
        # Words only; test_setup_windows_behaviour.py runs the rules.
        doc = ' '.join(self.doc().split())
        start = doc.index('What `setup-forWindows.ps1` does on later runs')
        text = doc[start:doc.index('UDP and TCP port 3478 and UDP ports 49160-49200 must reach', start)]
        # A run that is given no address no longer switches the relay off.
        self.assertNotIn('or without a public address turns off', text)
        for words in ('keeps what `.env` has: the site address, the public address, a relay that is on, and your '
                      '`Caddyfile`',
                      '`WABI_PORT_OUT` in `.env`, or 3001',
                      'a note behind the value stays',
                      'it puts all of them back as they were and stops',
                      'a value that runs over several lines',
                      "it checks a `WABI_TURN_URI` you wrote by the server's own rule",
                      'Any change you make to its own `WABI_TURN_ENABLED` line',
                      'may have a secret of its own: it stays on, with a note when the secret differs',
                      '`<file>.bak-<UTC time>`', 'The one exception to "your line stays"', 'owner question N3, still open',
                      'SETUP_WINDOWS_CALL_RELAY_SWITCH', 'b5edc54'):
            self.assertIn(words, text)
        for words in ('writes the rest of `.env`', 'Unlike `launch.sh`, it does not check the shape'):
            self.assertNotIn(words, doc)
        # An empty or missing key on a server with data stops the run instead.
        self.assertNotRegex(text, r'(?i)delet[^.]*JWT_SECRET[^.]*new')
        status = (ROOT / 'docs' / 'PROJECT_STATUS.md').read_text().splitlines()
        round_8c4 = next(line for line in status if line.startswith('- **Build round 8c4'))
        self.assertRegex(round_8c4, 'one exception in each script is the same, on Windows too')

    def test_cgnat_paragraph_mentions_the_setup_scripts(self):
        paragraphs = re.split(r'\n\s*\n', self.doc())
        cgnat = [p for p in paragraphs if p.startswith('An HTTP tunnel can expose Wabi behind CGNAT')]
        self.assertEqual(len(cgnat), 1)
        paragraph = ' '.join(cgnat[0].split())
        self.assertIn('setup scripts', paragraph)
        self.assertIn('Do not advertise a private address to public clients', paragraph)

    def test_windows_script_is_not_said_to_start_coturn(self):
        # setup-forWindows.ps1 starts nothing; it prints the compose command.
        doc = ' '.join(self.doc().split())
        self.assertNotIn('when they start coturn', doc.lower())
        self.assertNotIn('When they start coturn', doc)
        self.assertIn('--profile turn', doc)
        paragraphs = re.split(r'\n\s*\n', self.doc())
        cgnat = [' '.join(p.split()) for p in paragraphs
                 if p.startswith('An HTTP tunnel can expose Wabi behind CGNAT')]
        self.assertEqual(len(cgnat), 1)
        self.assertIn('starts nothing', cgnat[0])
        self.assertIn('--profile turn', cgnat[0])

    def test_way_back_covers_the_paused_mark_and_windows(self):
        paragraphs = [' '.join(p.split()) for p in re.split(r'\n\s*\n', self.doc())]
        way_back = [p for p in paragraphs if p.startswith('The way back:')]
        self.assertEqual(len(way_back), 1)
        self.assertIn('LAUNCH_CALL_RELAY_SWITCH', way_back[0])
        self.assertIn('SETUP_WINDOWS_CALL_RELAY_SWITCH', way_back[0])
        self.assertIn('`-DisableTurn`, or answering no to the TURN prompt, turns off only the switch the script turned '
                      'on itself', way_back[0])
        self.assertIn('-DisableTurn', way_back[0])
        doc = ' '.join(self.doc().split())
        self.assertNotIn('It never changes a `WABI_TURN_ENABLED`', doc)

    def test_peer_section_names_ipv6_forms_and_log_file(self):
        doc = self.doc()
        start = doc.index('## Where the relay may send traffic')
        end = doc.index('\n## ', start + 1)
        section = ' '.join(doc[start:end].split())
        for words in ('::ffff:0:0/96', '64:ff9b::/96', 'routable IPv6 address',
                      '/var/log/turnserver', 'Wrong address format',
                      'denied in the range'):
            self.assertIn(words, section)
        # The call check comes before reading the logs.
        call_check = section.index('a call between two networks still connects')
        self.assertLess(call_check, section.index('docker logs wabi-coturn'))
        self.assertLess(call_check, section.index('/var/log/turnserver'))

    def test_peer_section_says_relay_to_relay_allowed_only_for_own_address(self):
        # Words only: the entrypoint test renders the configuration, and the
        # owner's check with a real call is what proves such a call works.
        doc = self.doc()
        start = doc.index('## Where the relay may send traffic')
        end = doc.index('\n## ', start + 1)
        section = ' '.join(doc[start:end].split())
        for words in ('its own private address', 'White listing',
                      'calls where both people need this relay are allowed',
                      'write TURN_EXTERNAL_IP as one address',
                      "do NOT add allowed-peer-ip for this machine's own LAN address",
                      'direct only', 'Voice channels are not affected'):
            self.assertIn(words, section)
        self.assertNotIn('the relay also refuses calls where both people can only '
                         'connect through it', ' '.join(doc.split()))

    def test_makes_no_availability_promises(self):
        doc = self.doc()
        self.assertNotIn('production HA', doc)
        self.assertNotIn('guaranteed', doc.lower())

    def test_plain_compose_example_keeps_the_relay_off(self):
        self.assertRegex(ENV_EXAMPLE.read_text(), r'(?m)^WABI_TURN_ENABLED=false$')

    # Words only: the LaunchShCallRelayTest cases above run the behaviour these
    # sentences describe. They cannot prove the docs are complete or easy to
    # follow.
    def test_docs_say_when_launch_sh_stops_or_warns(self):
        doc = ' '.join(self.doc().split())
        self.assertNotIn('It stops with a plain message when a relay line in `.env` would '
                         'stop the server', doc)
        self.assertIn('refuse however Compose reads it', doc)
        self.assertIn('cannot be sure of', doc)
        self.assertIn('name the line and the reason, never the value', doc)
        self.assertIn('reads `.env` with bash', doc)
        self.assertIn('names the line number and does not show the line', doc)
        self.assertNotIn('may show part of that line', doc)
        # The coturn warning is only for a relay on this machine.
        self.assertIn('only when `WABI_TURN_URI` names this machine', doc)
        self.assertNotIn('names another IP address, the script says', doc)
        self.assertIn('names another public IP address of the same kind (IPv4 or IPv6), the script says', doc)
        # TURN_HMAC_KEY is added only on a run that starts coturn.
        self.assertNotIn('Running the new `launch.sh` once adds `TURN_HMAC_KEY`', doc)
        self.assertIn('Running the new `launch.sh` once with coturn', doc)
        self.assertIn('It never changes `WABI_TURN_SECRET`', doc)
        self.assertIn('missing or a placeholder', doc)
        # The paused path as built in cdc3166.
        self.assertNotIn('the next run that starts coturn sets it back to `true`.', doc)
        self.assertIn('names the three lines to delete', doc)

    def test_docs_name_the_rewrite_from_scratch(self):
        # configure_defaults runs on --reconfigure or when .env is missing or
        # empty, and writes .env again; a missing frontend/.env alone does not
        # (test_launch_keeps_env.py). JWT_SECRET is new. Since 22
        # December it saves the old file first (test_launch_proxy_switch.py). The "never changes" sentences hold only for ordinary runs.
        doc = ' '.join(self.doc().split())
        self.assertIn('--reconfigure', doc)
        self.assertIn('or a run when `.env` is missing or empty, writes `.env` again', doc)
        self.assertIn('When only `frontend/.env` is missing or empty, it writes that file and '
                      'does not write `.env` again', doc)
        self.assertIn('it first saves the old file as `.env.bak-<UTC time>`', doc)
        self.assertIn('earlier versions keep no copy', doc)
        self.assertIn('new `JWT_SECRET`', doc)
        self.assertIn('Copy `.env` first', doc)
        self.assertNotIn('It never changes `WABI_TURN_SECRET`; it adds', doc)
        self.assertIn('It never changes `WABI_TURN_SECRET` on an ordinary run', doc)
        for path in (AUDIT_REPORT, RECORD):
            rows = [' '.join(line.split()) for line in path.read_text().splitlines()
                    if line.startswith('| **F3, `scripts/launch.sh`.**')
                    or line.startswith('| F3, call relay |')]
            self.assertEqual(len(rows), 1, path)
            self.assertIn('--reconfigure', rows[0], path)
            self.assertIn('keeps no copy', rows[0], path)
            self.assertNotIn('It never deletes a line.', rows[0], path)

    def test_docs_say_what_deploy_clean_does_with_the_relay(self):
        # The interim sentence said the script never starts coturn. Since
        # f3c-launch-deploy-clean-starts-relay-only-when-server-uses-it it does
        # start it, when the verdict says the server will use this coturn, and
        # the doc says so and that --turn-profile forces it.
        doc = ' '.join(self.doc().split())
        self.assertIn('`scripts/deploy-clean.sh` does not change `.env`', doc)
        self.assertIn('rebuilds and recreates the `wabi-server` service', doc)
        self.assertIn('only when', doc)
        self.assertNotIn('starts coturn regardless', doc)
        self.assertIn('`--turn-profile` starts coturn even when the relay will not use it', doc)
        self.assertIn('With an empty `TURN_HMAC_KEY`, in `.env` or in the shell, it starts no coturn either way', doc)
        self.assertIn("It never stops a coturn itself", doc)
        self.assertNotIn('does not switch the server\'s call relay on', doc)
        # It named services the compose file does not define; that is repaired.
        self.assertNotIn('names services that `docker-compose.yml` does not define', doc)

    def test_audit_report_does_not_claim_launch_never_prints_a_secret(self):
        rows = [line for line in AUDIT_REPORT.read_text().splitlines()
                if line.startswith('| **F3, `scripts/launch.sh`.**')]
        self.assertEqual(len(rows), 1)
        row = ' '.join(rows[0].split())
        self.assertNotIn('It never prints a secret', row)
        self.assertIn('never the value', row)
        for commit in ('5e9eefc', 'deb0445', 'cdc3166', '2108b6e'):
            self.assertIn(commit, row)


if __name__ == '__main__':
    unittest.main()
