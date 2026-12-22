"""What scripts/deploy-clean.sh does with the call relay, and what it changes.

deploy-clean.sh rebuilds and recreates the Wabi server on a running install. It
must not name a service the compose file does not have: under `set -e` the run
stops there, halfway through a deployment.

Since f3c-launch-deploy-clean-starts-relay-only-when-server-uses-it it also
reads .env through the shared relay rules and starts coturn only when the
server's relay will use the coturn this machine runs. It changes no .env.

These tests run the real script against a temporary directory holding a copy of
docker-compose.yml and a test .env, with a stand-in `docker` first on PATH that
records its arguments. They cannot prove real Docker or Podman behaviour, that
containers are recreated, that the server receives the values, or that a call
works afterwards.
"""

import os
import pathlib
import re
import shutil
import stat
import subprocess
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
DEPLOY_CLEAN = ROOT / 'scripts' / 'deploy-clean.sh'
COMPOSE = ROOT / 'docker-compose.yml'
TURN_SETUP = ROOT / 'docs' / 'deployment' / 'TURN_SETUP.md'


def compose_service_names(text: str) -> set:
    """Top-level service names under `services:` in a compose file."""
    names = set()
    in_services = False
    for line in text.splitlines():
        if re.match(r'^services:\s*$', line):
            in_services = True
            continue
        if in_services:
            if re.match(r'^[A-Za-z]', line):
                break
            match = re.match(r'^  ([A-Za-z0-9_-]+):\s*$', line)
            if match:
                names.add(match.group(1))
    return names


def deploy_clean_service_references(text: str) -> list:
    """(name, service) pairs for every service deploy-clean.sh names to compose."""
    references = []
    match = re.search(r'^app_services=\(([^)]*)\)', text, re.M)
    if match:
        for name in match.group(1).split():
            references.append(('app_services', name))
    for line in text.splitlines():
        if ' up ' not in line:
            continue
        # The service names are the words after the final ' -d ' option block,
        # i.e. the last shell words of the up command.
        stripped = line.strip()
        if stripped.startswith('#'):
            continue
        words = stripped.replace('"', ' ').split()
        if 'up' not in words:
            continue
        after_up = words[words.index('up') + 1:]
        for word in after_up:
            if word.startswith('-') or '$' in word:
                continue
            references.append(('up', word))
    return references


class DeployCleanServiceTest(unittest.TestCase):
    def test_the_readers_see_services_and_references(self):
        # Guards against a test that passes because nothing was read at all.
        services = compose_service_names(COMPOSE.read_text())
        self.assertGreaterEqual(len(services), 5, sorted(services))
        self.assertIn('coturn', services)
        self.assertIn('livekit', services)
        self.assertIn(('app_services', 'wabi-server'),
                      deploy_clean_service_references(DEPLOY_CLEAN.read_text()))

    def test_every_service_named_exists_in_the_compose_file(self):
        services = compose_service_names(COMPOSE.read_text())
        self.assertIn('wabi-server', services, 'the compose file has no wabi-server service')
        references = deploy_clean_service_references(DEPLOY_CLEAN.read_text())
        self.assertTrue(references, 'deploy-clean.sh names no service to update')
        missing = sorted({name for _, name in references if name not in services})
        self.assertEqual(
            missing, [],
            'deploy-clean.sh names services docker-compose.yml does not define: '
            + ', '.join(missing))


class DeployCleanCallRelayTest(unittest.TestCase):
    """Every run starts the server's relay only when the server will use it."""

    BASE = 'TURN_HMAC_KEY=k1\nTURN_EXTERNAL_IP=203.0.113.7\n'

    def run_deploy(self, env_text: str, arguments=(), shell_env=None, env_file=True):
        """Run the real script in a temporary install; return (code, output, calls, dir)."""
        directory = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(lambda: subprocess.run(['rm', '-rf', str(directory)]))
        shutil.copy(COMPOSE, directory / 'docker-compose.yml')
        if env_file:
            (directory / '.env').write_bytes(env_text.encode())
        before = (directory / '.env').read_bytes() if env_file else None

        # A stand-in docker that records its arguments, one call per line.
        log = directory / 'docker-calls.log'
        stand_in = directory / 'docker'
        stand_in.write_text(
            '#!/usr/bin/env bash\n'
            f'printf "%s\\n" "$*" >> {str(log)!r}\n'
            'exit 0\n')
        stand_in.chmod(stand_in.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)

        env = {k: v for k, v in os.environ.items()
               if not k.startswith(('WABI_TURN_', 'TURN_', 'LAUNCH_CALL_RELAY', 'USE_TURN_PROFILE',
                                    'WABI_CONTAINER_RUNTIME', 'CONTAINER_'))}
        env['PATH'] = f'{directory}{os.pathsep}{env.get("PATH", "")}'
        env['WABI_CONTAINER_RUNTIME'] = 'docker'
        env.update(shell_env or {})

        result = subprocess.run(['bash', str(DEPLOY_CLEAN), *arguments],
                                capture_output=True, text=True, cwd=str(directory),
                                env=env, stdin=subprocess.DEVNULL, timeout=120)
        output = result.stdout + result.stderr
        calls = log.read_text().splitlines() if log.exists() else []
        if env_file:
            self.assertEqual((directory / '.env').read_bytes(), before, '.env changed')
        return result.returncode, output, calls, directory

    @staticmethod
    def compose_actions(calls):
        """The recorded calls that do something, ignoring version and help probes."""
        actions = []
        for call in calls:
            words = call.split()
            if not words:
                continue
            if words[0] == 'compose' and any(w in words for w in ('config', 'up', 'stop', 'down')):
                actions.append(call)
            elif words[0] in ('image', 'container'):
                actions.append(call)
        return actions

    @staticmethod
    def coturn_calls(calls):
        return [call for call in calls if '--profile turn' in call or re.search(r'\bcoturn\b', call)]

    def test_the_stand_in_sees_one_server_update(self):
        # Guards against a test that passes because nothing ran at all.
        code, output, calls, _ = self.run_deploy(self.BASE, ['--no-turn-profile'])
        self.assertEqual(code, 0, output)
        ups = [c for c in calls if ' up ' in c]
        self.assertEqual(len(ups), 1, calls)
        self.assertIn('wabi-server', ups[0])

    def test_off_env_starts_no_coturn(self):
        code, output, calls, _ = self.run_deploy(self.BASE)
        self.assertEqual(code, 0, output)
        self.assertEqual(self.coturn_calls(calls), [], calls)
        self.assertIn('Call relay: off because', output)
        # The server is still updated: the relay line is not a reason to stop.
        self.assertTrue([c for c in calls if ' up ' in c and 'wabi-server' in c], calls)

    def test_on_env_starting_the_server_uses_coturn_starts_it(self):
        text = self.BASE + 'WABI_TURN_ENABLED=true\nWABI_TURN_URI=turn:203.0.113.7:3478\n'
        code, output, calls, _ = self.run_deploy(text)
        self.assertEqual(code, 0, output)
        self.assertIn('Call relay: on', output)
        started = [c for c in self.coturn_calls(calls) if ' up ' in c]
        self.assertTrue(started, calls)
        self.assertIn('--profile turn', started[0])

    def test_a_differing_secret_starts_no_coturn_and_names_the_secret(self):
        text = (self.BASE + 'WABI_TURN_ENABLED=true\nWABI_TURN_URI=turn:203.0.113.7:3478\n'
                'WABI_TURN_SECRET=zq-other\n')
        code, output, calls, _ = self.run_deploy(text)
        self.assertEqual(code, 0, output)
        self.assertEqual(self.coturn_calls(calls), [], calls)
        self.assertIn('secret', output)
        self.assertNotIn('zq-other', output, 'the script printed a relay secret')

    def test_a_relay_on_another_machine_starts_no_coturn(self):
        text = self.BASE + 'WABI_TURN_ENABLED=true\nWABI_TURN_URI=turns:198.51.100.4:443\n'
        code, output, calls, _ = self.run_deploy(text)
        self.assertEqual(code, 0, output)
        self.assertEqual(self.coturn_calls(calls), [], calls)
        self.assertIn('another machine', output)

    def test_a_refused_relay_line_warns_and_still_updates_the_server(self):
        text = self.BASE + 'WABI_TURN_ENABLED=true\nWABI_TURN_URI=turn:u:zq-pass@203.0.113.7:3478\n'
        code, output, calls, _ = self.run_deploy(text)
        self.assertEqual(code, 0, output)
        self.assertIn('[deploy] Warning: the server will refuse to start', output)
        self.assertEqual(self.coturn_calls(calls), [], calls)
        self.assertNotIn('zq-pass', output, 'the script printed a relay address with a login in it')
        self.assertTrue([c for c in calls if ' up ' in c], calls)

    def test_asking_for_the_relay_anyway_starts_coturn_and_warns(self):
        code, output, calls, _ = self.run_deploy(self.BASE, ['--turn-profile'])
        self.assertEqual(code, 0, output)
        self.assertTrue([c for c in self.coturn_calls(calls) if ' up ' in c], calls)
        self.assertIn('[deploy] Warning', output)
        self.assertIn('Call relay: off because', output)

    def test_use_turn_profile_true_in_the_environment_is_honoured(self):
        code, output, calls, _ = self.run_deploy(self.BASE, shell_env={'USE_TURN_PROFILE': 'true'})
        self.assertEqual(code, 0, output)
        self.assertTrue([c for c in self.coturn_calls(calls) if ' up ' in c], calls)
        self.assertIn('[deploy] Warning', output)

    def test_no_turn_profile_argument_wins_over_an_on_env(self):
        text = self.BASE + 'WABI_TURN_ENABLED=true\nWABI_TURN_URI=turn:203.0.113.7:3478\n'
        code, output, calls, _ = self.run_deploy(text, ['--no-turn-profile'])
        self.assertEqual(code, 0, output)
        self.assertEqual(self.coturn_calls(calls), [], calls)

    def test_a_line_the_script_cannot_be_sure_of_starts_coturn_as_before(self):
        text = (self.BASE + 'WABI_TURN_ENABLED=true # on\n'
                'WABI_TURN_URI=turn:203.0.113.7:3478\n')
        code, output, calls, _ = self.run_deploy(text)
        self.assertEqual(code, 0, output)
        self.assertTrue([c for c in self.coturn_calls(calls) if ' up ' in c], calls)
        self.assertIn('cannot be sure', output)

    def test_a_secret_in_the_shell_overrides_the_env_file(self):
        # Compose fills coturn's TURN_HMAC_KEY in from the shell first
        # (docker-compose.yml:169), so a .env that looks consistent can still
        # hand coturn a different secret.
        text = self.BASE + 'WABI_TURN_ENABLED=true\nWABI_TURN_URI=turn:203.0.113.7:3478\n'
        code, output, calls, _ = self.run_deploy(
            text, shell_env={'TURN_HMAC_KEY': 'zq-from-the-shell'})
        self.assertEqual(code, 0, output)
        self.assertIn('cannot be sure', output)
        self.assertNotIn('zq-from-the-shell', output, 'the script printed a relay secret')
        self.assertTrue([c for c in self.coturn_calls(calls) if ' up ' in c], calls)

    def test_an_empty_secret_starts_no_coturn(self):
        # coturn exits without a secret, so starting it would only fail.
        text = 'TURN_HMAC_KEY=\nTURN_EXTERNAL_IP=203.0.113.7\n'
        code, output, calls, _ = self.run_deploy(text, ['--turn-profile'])
        self.assertEqual(code, 0, output)
        self.assertEqual(self.coturn_calls(calls), [], calls)
        self.assertIn('TURN_HMAC_KEY', output)

    def test_a_coturn_left_from_an_earlier_run_gets_a_stop_command(self):
        code, output, calls, _ = self.run_deploy(self.BASE)
        self.assertEqual(code, 0, output)
        self.assertIn('--profile turn stop coturn', output)
        self.assertEqual([c for c in calls if ' stop ' in c], [], 'the script stopped coturn itself')

    def test_a_missing_env_file_says_so_and_starts_no_coturn(self):
        code, output, calls, _ = self.run_deploy('', env_file=False)
        self.assertEqual(code, 0, output)
        self.assertEqual(self.coturn_calls(calls), [], calls)
        self.assertIn('Call relay: off because', output)

    def test_neither_relay_line_ever_prints_a_secret(self):
        text = (self.BASE + 'WABI_TURN_ENABLED=true\n'
                'WABI_TURN_URI=turns:zq-user:zq-pass@203.0.113.7:443\n')
        for arguments in ((), ('--turn-profile',)):
            with self.subTest(arguments=arguments):
                code, output, calls, _ = self.run_deploy(text, arguments)
                self.assertEqual(code, 0, output)
                for secret in ('zq-pass', 'zq-user', 'k1'):
                    self.assertNotIn(secret, output)


class TurnSetupRelayWordsTest(unittest.TestCase):
    def test_the_guide_says_what_deploy_clean_does_with_the_relay(self):
        text = TURN_SETUP.read_text()
        self.assertIn('deploy-clean.sh', text)
        # The paragraph is read with its backticks stripped, so the words the
        # guide shows a reader are what is checked.
        paragraph = text[text.index('deploy-clean.sh'):].replace('`', '')
        self.assertIn('does not change .env', paragraph)
        for phrase in ('--turn-profile', '--no-turn-profile', 'says so at start',
                       'only when', 'stop coturn'):
            self.assertIn(phrase, paragraph, phrase)


if __name__ == '__main__':
    unittest.main()
