"""What scripts/deploy-clean.sh does with the call relay, and what it changes.

deploy-clean.sh rebuilds and recreates the Wabi server on a running install. It
must not name a service the compose file does not have: under `set -e` the run
stops there, halfway through a deployment.

Since f3c-launch-deploy-clean-starts-relay-only-when-server-uses-it it also
reads .env through the shared relay rules and starts coturn only when the
server's relay will use the coturn this machine runs. It changes no .env.

These tests run the real script against a temporary directory holding a copy of
docker-compose.yml and a test .env, with a stand-in `docker` first on PATH that
records its arguments. Every run also checks that no file in the install or
beside the script was written, and that no relay secret was printed. They
cannot prove real Docker or Podman behaviour, that containers are recreated,
that the server receives the values, or that a call works afterwards.
"""

import os
import pathlib
import re
import shlex
import shutil
import stat
import subprocess
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
DEPLOY_CLEAN = ROOT / 'scripts' / 'deploy-clean.sh'
CONTAINER_RUNTIME_LIB = ROOT / 'scripts' / 'lib' / 'container-runtime.sh'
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

    KEY = 'zq-coturn-key'
    BASE = f'TURN_HMAC_KEY={KEY}\nTURN_EXTERNAL_IP=203.0.113.7\n'
    ON = 'WABI_TURN_ENABLED=true\nWABI_TURN_URI=turn:203.0.113.7:3478\n'

    # Names in the caller's shell that change what the script does.
    SHELL_NAMES = ('WABI_TURN_', 'TURN_', 'LAUNCH_CALL_RELAY', 'CONTAINER_', 'COMPOSE_', 'WABI_MODE',
                   'WABI_RUNTIME', 'WABI_CONTAINER_RUNTIME', 'USE_', 'SFU_', 'LIVEKIT_', 'PRUNE_')
    # The stand-in's own record, the one file a run may write.
    CALL_LOG = 'docker-calls.log'

    @classmethod
    def install_files(cls, directory: pathlib.Path) -> dict:
        """Every file of the install: relative name to its bytes and time."""
        files = {}
        for path in sorted(directory.rglob('*')):
            name = str(path.relative_to(directory))
            if name == cls.CALL_LOG:
                continue
            files[name] = (path.read_bytes(), path.stat().st_mtime_ns) if path.is_file() else 'folder'
        return files

    @staticmethod
    def script_files() -> dict:
        """scripts/ and scripts/lib, by size and time only: scripts/ can hold a large local build."""
        files = {}
        for folder in (ROOT / 'scripts', ROOT / 'scripts' / 'lib'):
            for path in folder.iterdir():
                if path.name == '__pycache__':
                    continue
                info = path.lstat()
                files[str(path.relative_to(ROOT))] = (
                    (info.st_size, info.st_mtime_ns) if path.is_file() else 'folder')
        return files

    @staticmethod
    def changed(before: dict, after: dict) -> list:
        """Names that were added, removed or changed. Never what is in them."""
        return sorted(name for name in before.keys() | after.keys()
                      if before.get(name) != after.get(name))

    @staticmethod
    def relay_secrets(env_texts, shell_env) -> list:
        """(name, value) of every relay secret a run is given."""
        secrets = []
        for text in env_texts:
            for line in text.splitlines():
                match = re.match(r'\s*(?:export\s+)?(\w+)\s*=(.*)$', line)
                if match is None:
                    continue
                name, value = match.group(1), re.sub(r'\s+#.*$', '', match.group(2)).strip().strip('"\'')
                if name in ('TURN_HMAC_KEY', 'WABI_TURN_SECRET'):
                    secrets.append((name, value))
                elif name == 'WABI_TURN_URI' and '@' in value:
                    login = re.sub(r'^turns?:(//)?', '', value).rsplit('@', 1)[0]
                    secrets.append(('the login in WABI_TURN_URI', login))
        secrets.append(('TURN_HMAC_KEY from the shell', shell_env.get('TURN_HMAC_KEY', '')))
        return [(name, value) for name, value in secrets if value]

    def run_deploy(self, env_text: str, arguments=(), shell_env=None, env_file=True, files=None,
                   script=None, runtime='docker', runtime_version='stand-in version 0.0.0'):
        """Run the real script in a temporary install; return (code, output, calls, dir).

        files adds more files to the install (relative name to text), script runs
        one of them instead of the repository's deploy-clean.sh, runtime names the
        stand-in, and runtime_version is what its --version prints.
        """
        files = files or {}
        shell_env = shell_env or {}
        directory = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(lambda: subprocess.run(['rm', '-rf', str(directory)]))
        shutil.copy(COMPOSE, directory / 'docker-compose.yml')
        if env_file:
            (directory / '.env').write_bytes(env_text.encode())
        for name, text in files.items():
            (directory / name).parent.mkdir(parents=True, exist_ok=True)
            (directory / name).write_bytes(text.encode())

        # A stand-in docker or podman that records its arguments, one call per line.
        log = directory / self.CALL_LOG
        stand_in = directory / runtime
        stand_in.write_text(
            '#!/usr/bin/env bash\n'
            f'printf "%s\\n" "$*" >> {shlex.quote(str(log))}\n'
            f'[[ "$*" != "--version" ]] || printf "%s\\n" {shlex.quote(runtime_version)}\n'
            'exit 0\n')
        stand_in.chmod(stand_in.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)

        env = {k: v for k, v in os.environ.items() if not k.startswith(self.SHELL_NAMES)}
        env['PATH'] = f'{directory}{os.pathsep}{env.get("PATH", "")}'
        env['WABI_CONTAINER_RUNTIME'] = runtime
        env.update(shell_env)

        install_before, scripts_before = self.install_files(directory), self.script_files()
        result = subprocess.run(['bash', str(directory / script if script else DEPLOY_CLEAN), *arguments],
                                capture_output=True, text=True, cwd=str(directory),
                                env=env, stdin=subprocess.DEVNULL, timeout=120)
        output = result.stdout + result.stderr
        calls = log.read_text().splitlines() if log.exists() else []

        self.assertEqual(self.changed(install_before, self.install_files(directory)), [],
                         'the run wrote, added or removed files in the install')
        self.assertEqual(self.changed(scripts_before, self.script_files()), [],
                         'the run wrote, added or removed files beside the script')
        env_texts = [env_text] + [text for name, text in files.items() if name.endswith('.env')]
        for name, value in self.relay_secrets(env_texts, shell_env):
            # A failure names the setting, never its value.
            self.assertTrue(len(value) >= 8, f'{name} is too short here to be looked for in the output')
            self.assertTrue(value not in output, f'{name} is in the output')
            self.assertTrue(value not in '\n'.join(calls), f'{name} is in the {runtime} arguments')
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

    def test_podman_gets_the_same_server_update(self):
        code, output, calls, _ = self.run_deploy(self.BASE, runtime='podman')
        self.assertEqual(code, 0, output)
        self.assertIn('Container runtime: Podman (podman compose)', output)
        self.assertEqual(len([c for c in calls if ' up ' in c and 'wabi-server' in c]), 1, calls)

    def test_podman_runs_leave_other_containers_alone(self):
        # podman-compose can remove every container of the project with
        # --remove-orphans. The docker command can also be Podman's stand-in.
        said = '[deploy] Podman: a container of a service that is no longer in the compose file is left as it is.'
        for runtime, version, podman in (
                ('podman', 'podman version 5.2.0', True), ('docker', 'podman version 5.2.0', True),
                ('docker', 'Docker version 27.3.1, build made-up', False)):
            with self.subTest(runtime=runtime, version=version):
                code, output, calls, _ = self.run_deploy(
                    self.BASE + self.ON, runtime=runtime, runtime_version=version,
                    shell_env={'USE_SFU_PROFILE': 'true'})
                self.assertEqual(code, 0, output)
                ups = [call.split() for call in calls if ' up ' in call]
                self.assertEqual([words[-1] for words in ups], ['wabi-server', 'coturn', 'livekit'], calls)
                for words in ups:
                    self.assertEqual('--remove-orphans' in words, not podman, words)
                    self.assertIn('-d', words)
                    self.assertIn('--build', words)
                self.assertEqual(output.count(said), 1 if podman else 0, output)

    def test_the_server_is_updated_when_the_relay_is_on(self):
        code, output, calls, _ = self.run_deploy(self.BASE + self.ON)
        self.assertEqual(code, 0, output)
        ups = [call.split() for call in calls if ' up ' in call]
        self.assertEqual(len(ups), 2, calls)
        server = [words for words in ups if 'wabi-server' in words]
        self.assertEqual(len(server), 1, calls)
        self.assertIn('--build', server[0])
        self.assertEqual(len([words for words in ups if 'coturn' in words]), 1, calls)

    def test_the_env_beside_the_compose_file_is_read(self):
        # Compose reads the .env beside the first compose file, not the one in
        # the folder the script is started from.
        off = 'TURN_HMAC_KEY=zq-other-folder\nTURN_EXTERNAL_IP=203.0.113.7\n'
        for here, beside, starts in ((off, self.BASE + self.ON, True), (self.BASE + self.ON, off, False)):
            with self.subTest(coturn_starts=starts):
                code, output, calls, _ = self.run_deploy(
                    here, shell_env={'COMPOSE_FILE': 'sub/docker-compose.yml'},
                    files={'sub/docker-compose.yml': COMPOSE.read_text(), 'sub/.env': beside})
                self.assertEqual(code, 0, output)
                self.assertIn('Call relay: on' if starts else 'Call relay: off because', output)
                self.assertEqual(bool(self.coturn_calls(calls)), starts, calls)

    def test_use_turn_profile_false_starts_no_coturn(self):
        code, output, calls, _ = self.run_deploy(self.BASE + self.ON, shell_env={'USE_TURN_PROFILE': 'false'})
        self.assertEqual(code, 0, output)
        self.assertEqual(self.coturn_calls(calls), [], calls)
        self.assertTrue([c for c in calls if ' up ' in c and 'wabi-server' in c], calls)

    def test_an_equal_shell_secret_changes_nothing(self):
        plain = self.run_deploy(self.BASE + self.ON)
        equal = self.run_deploy(self.BASE + self.ON, shell_env={'TURN_HMAC_KEY': self.KEY})
        self.assertIn('[deploy] Call relay: on (from .env).', plain[1])
        self.assertEqual(equal[:3], plain[:3])

    def test_a_missing_rules_file_stops_before_any_docker_call(self):
        # deploy-clean.sh copied out without the library it reads .env with.
        code, output, calls, _ = self.run_deploy(
            self.BASE + self.ON, script='scripts/deploy-clean.sh',
            files={'scripts/deploy-clean.sh': DEPLOY_CLEAN.read_text(),
                   'scripts/lib/container-runtime.sh': CONTAINER_RUNTIME_LIB.read_text()})
        self.assertNotEqual(code, 0, output)
        self.assertIn('scripts/lib/call-relay.sh is missing', output)
        self.assertIn('git pull', output)
        self.assertEqual(calls, [])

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

    def test_a_shell_secret_does_not_switch_the_relay_on(self):
        for switch in ('', 'WABI_TURN_ENABLED=false\n'):
            with self.subTest(switch=switch):
                code, output, calls, _ = self.run_deploy(
                    self.BASE + switch, shell_env={'TURN_HMAC_KEY': 'zq-from-the-shell'})
                self.assertEqual(code, 0, output)
                self.assertIn('Call relay: off because WABI_TURN_ENABLED is off in .env.', output)
                self.assertEqual(self.coturn_calls(calls), [], calls)

    def test_an_off_switch_that_is_not_plain_starts_no_coturn(self):
        for name, text in (
                ('Windows line ends', (self.BASE + 'WABI_TURN_ENABLED=false\n').replace('\n', '\r\n')),
                ('a comment', self.BASE + 'WABI_TURN_ENABLED=false # was: true\n')):
            with self.subTest(name=name):
                code, output, calls, _ = self.run_deploy(text)
                self.assertEqual(code, 0, output)
                self.assertIn('Call relay: off because', output)
                self.assertEqual(self.coturn_calls(calls), [], calls)

    def test_a_comment_that_says_false_does_not_switch_the_relay_off(self):
        # Compose reads the line as true, so the calls use this coturn.
        code, output, calls, _ = self.run_deploy(
            self.BASE + self.ON.replace('=true\n', '=true # was: false\n'))
        self.assertEqual(code, 0, output)
        self.assertIn('cannot be sure', output)
        self.assertTrue([c for c in self.coturn_calls(calls) if ' up ' in c], calls)

    def test_an_old_switch_inside_a_note_does_not_leave_coturn_out(self):
        # Compose reads the relay as on: the other line is text of NOTE.
        code, output, calls, _ = self.run_deploy(
            self.BASE + self.ON + "NOTE='old settings:\nWABI_TURN_ENABLED=false\nend'\n")
        self.assertEqual(code, 0, output)
        self.assertIn('cannot be sure', output)
        self.assertTrue([c for c in self.coturn_calls(calls) if ' up ' in c], calls)

    def test_a_secret_set_to_nothing_in_the_shell_starts_no_coturn(self):
        # Compose gives coturn the shell's empty value, and coturn exits at once.
        for arguments in ((), ('--turn-profile',)):
            with self.subTest(arguments=arguments):
                code, output, calls, _ = self.run_deploy(
                    self.BASE + self.ON, arguments, shell_env={'TURN_HMAC_KEY': ''})
                self.assertEqual(code, 0, output)
                self.assertEqual(self.coturn_calls(calls), [], calls)
                self.assertIn('Not starting coturn: TURN_HMAC_KEY is set to nothing in the environment', output)
                self.assertIn('unset TURN_HMAC_KEY', output)
                self.assertTrue([c for c in calls if ' up ' in c and 'wabi-server' in c], calls)

    def test_an_empty_secret_starts_no_coturn(self):
        # coturn exits without a secret, so starting it would only fail.
        text = 'TURN_HMAC_KEY=\nTURN_EXTERNAL_IP=203.0.113.7\n'
        code, output, calls, _ = self.run_deploy(text, ['--turn-profile'])
        self.assertEqual(code, 0, output)
        self.assertEqual(self.coturn_calls(calls), [], calls)
        self.assertIn('TURN_HMAC_KEY', output)

    def test_an_empty_secret_is_not_said_to_be_started(self):
        for name, shell_env in (('in .env', {}), ('in the shell', {'TURN_HMAC_KEY': ''})):
            text = self.BASE if shell_env else 'TURN_HMAC_KEY=\nTURN_EXTERNAL_IP=203.0.113.7\n'
            for arguments in ((), ('--turn-profile',)):
                with self.subTest(empty=name, arguments=arguments):
                    code, output, calls, _ = self.run_deploy(text, arguments, shell_env=shell_env)
                    self.assertEqual(code, 0, output)
                    self.assertEqual(self.coturn_calls(calls), [], calls)
                    self.assertEqual(output.count('Not starting coturn'), 1, output)
                    self.assertIn('coturn exits at once without a secret', output)
                    self.assertNotIn('is being started', output)
                    # Neither would help while the secret is empty.
                    self.assertNotIn('run again with --turn-profile', output)
                    self.assertNotIn('stop coturn', output)

    def test_no_turn_profile_says_nothing_about_an_empty_secret(self):
        for shell_env in ({}, {'TURN_HMAC_KEY': ''}):
            with self.subTest(shell_env=shell_env):
                code, output, calls, _ = self.run_deploy(
                    'TURN_HMAC_KEY=\nTURN_EXTERNAL_IP=203.0.113.7\n', ['--no-turn-profile'], shell_env=shell_env)
                self.assertEqual(code, 0, output)
                self.assertEqual(self.coturn_calls(calls), [], calls)
                self.assertNotIn('Not starting coturn', output)

    def test_an_odd_use_turn_profile_still_updates_the_server(self):
        # (USE_TURN_PROFILE, .env, coturn is started, the script warns)
        for value, text, starts, warns in (
                ('0', self.BASE + self.ON, False, False), ('no', self.BASE + self.ON, False, False),
                ('Off', self.BASE + self.ON, False, False),
                ('1', self.BASE, True, False), ('yes', self.BASE, True, False), ('ON', self.BASE, True, False),
                ('zq-odd-value', self.BASE, False, True), ('zq-odd-value', self.BASE + self.ON, True, True)):
            with self.subTest(value=value, starts=starts):
                code, output, calls, _ = self.run_deploy(text, shell_env={'USE_TURN_PROFILE': value})
                self.assertEqual(code, 0, output)
                self.assertTrue([c for c in calls if ' up ' in c and 'wabi-server' in c], calls)
                self.assertEqual(bool(self.coturn_calls(calls)), starts, calls)
                self.assertEqual('USE_TURN_PROFILE is not auto, true or false' in output, warns, output)
                self.assertNotIn('zq-odd-value', output)

    def test_the_stop_command_names_the_compose_files(self):
        for shell_env, command in (
                ({}, 'docker compose -f docker-compose.yml --profile turn stop coturn'),
                ({'COMPOSE_FILE': 'sub/one.yml:two.yml'},
                 'docker compose -f sub/one.yml -f two.yml --profile turn stop coturn')):
            with self.subTest(command=command):
                files = {name: COMPOSE.read_text() for name in ('sub/one.yml', 'two.yml')}
                code, output, calls, _ = self.run_deploy(self.BASE, shell_env=shell_env, files=files)
                self.assertEqual(code, 0, output)
                self.assertIn(f'If nothing uses it, stop it with: {command}\n', output)

    def test_the_not_starting_line_names_turn_profile(self):
        elsewhere = 'WABI_TURN_ENABLED=true\nWABI_TURN_URI=turns:198.51.100.4:443\n'
        for name, text in (('off', self.BASE), ('another machine', self.BASE + elsewhere)):
            with self.subTest(relay=name):
                code, output, calls, _ = self.run_deploy(text)
                self.assertEqual(code, 0, output)
                self.assertEqual(self.coturn_calls(calls), [], calls)
                self.assertIn("Not starting coturn: going by .env, the server's call relay will not use it. "
                              'To start or update it anyway, run again with --turn-profile.', output)
                self.assertEqual('coturn on this machine is not started for it' in output, name != 'off', output)

    def test_a_warning_says_what_starting_coturn_goes_against(self):
        for name, text, arguments, words in (
                ('sure', self.BASE, ['--turn-profile'],
                 "but going by .env the server's call relay will not use it: WABI_TURN_ENABLED is off in .env."),
                ('unsure', self.BASE + self.ON + f'WABI_TURN_SECRET={self.KEY} # same\n', [],
                 "but deploy-clean.sh cannot be sure that the server's call relay will use it: "
                 'WABI_TURN_SECRET and TURN_HMAC_KEY in .env may differ')):
            with self.subTest(name=name):
                code, output, calls, _ = self.run_deploy(text, arguments)
                self.assertEqual(code, 0, output)
                self.assertTrue([c for c in self.coturn_calls(calls) if ' up ' in c], calls)
                self.assertIn('[deploy] Warning: coturn is being started or updated, ' + words, output)

    def test_a_missing_key_line_warns_when_coturn_is_started(self):
        # Another compose file may set it, so the script only says so.
        text = 'TURN_EXTERNAL_IP=203.0.113.7\n'
        words = 'TURN_HMAC_KEY is neither in .env nor in the environment this script runs in'
        code, output, calls, _ = self.run_deploy(text, ['--turn-profile'])
        self.assertEqual(code, 0, output)
        self.assertTrue([c for c in self.coturn_calls(calls) if ' up ' in c], calls)
        self.assertIn(words, output)
        for arguments, shell_env in (([], {}), (['--turn-profile'], {'TURN_HMAC_KEY': 'zq-from-the-shell'})):
            with self.subTest(arguments=arguments):
                self.assertNotIn(words, self.run_deploy(text, arguments, shell_env=shell_env)[1])

    def test_the_help_text_says_when_coturn_is_not_started(self):
        code, output, calls, _ = self.run_deploy(self.BASE, ['--help'])
        self.assertEqual((code, calls), (0, []))
        words = ' '.join(output.split())
        self.assertIn('Not when TURN_HMAC_KEY is empty: coturn exits at once without a secret.', words)
        self.assertIn('1/yes/on and 0/no/off are accepted too, and anything else counts as auto', words)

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
                for secret in ('zq-pass', 'zq-user', self.KEY):
                    self.assertNotIn(secret, output)


class TurnSetupRelayWordsTest(unittest.TestCase):
    def test_the_guide_says_what_deploy_clean_does_with_the_relay(self):
        # Where a line is broken in the guide does not matter.
        text = ' '.join(TURN_SETUP.read_text().split())
        self.assertIn('deploy-clean.sh', text)
        # The paragraph is read with its backticks stripped, so the words the
        # guide shows a reader are what is checked.
        paragraph = text[text.index('deploy-clean.sh'):].replace('`', '')
        self.assertIn('does not change .env', paragraph)
        for phrase in ('--turn-profile', '--no-turn-profile', 'says so at start',
                       'only when', 'stop coturn', 'cannot be sure',
                       '-f docker-compose.yml --profile turn stop coturn', 'has not been run on a real Podman'):
            self.assertIn(phrase, paragraph, phrase)


if __name__ == '__main__':
    unittest.main()
