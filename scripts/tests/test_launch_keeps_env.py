"""What scripts/launch.sh does to an .env that is already there.

A missing frontend/.env is no reason to write .env again: an install made with
docker compose never has that file. These run the real script in a temporary
install with a stand-in docker (test_launch_proxy_switch.py). They cannot prove
what a real Compose or a real server makes of the result.
"""

import re
import unittest

from test_launch_proxy_switch import PROXY, READY, SECRET, Install

ROOT_KEY = 'ab' * 32
# Lines an operator adds to .env that launch.sh never writes itself.
OWN = f'''# my own note
WABI_UPLOADS_DIR=/app/uploads
WABI_PORT_OUT=8443
WABI_TRUSTED_PROXIES=192.0.2.9/32
WABI_CORS_ORIGINS=https://wabi.example,https://two.example
WABI_ADMIN_USER_IDS=1,2
WABI_OPERATOR_SECRET={SECRET}-door
WABI_MAX_BODY_SIZE=200000000
WABI_LORE_ENABLED=true
WABI_HTTP_TIMEOUT_SECS=60  # slow line
export MY_EXPORTED=yes
'''
RELAY = f'WABI_TURN_ENABLED=true\nWABI_TURN_URI=turn:203.0.113.10:3478\nWABI_TURN_SECRET={SECRET}\n'
MINE = 'COMPOSE_FILE=docker-compose.yml:docker-compose.mine.yml\n'
SIGN_OUT = 'everyone signs in again'


class KeepsEnv(Install):
    def install_with_own_file(self, *args, **kwargs):
        root = self.install(*args, **kwargs)
        (root / 'docker-compose.mine.yml').write_text('services: {}\n')
        return root

    def lines(self, root) -> list:
        return (root / '.env').read_text().splitlines()

    def assert_lines_kept(self, root, text: str):
        have = self.lines(root)
        self.assertEqual([line for line in text.splitlines() if line not in have], [])


class MissingFrontendEnvTest(KeepsEnv):
    def test_every_line_of_a_docker_install_stays(self):
        for name, extra in (('direct', MINE), ('proxy', PROXY + MINE)):
            for frontend in (None, ''):
                with self.subTest(name, frontend=frontend):
                    old = READY + OWN + RELAY + extra
                    root = self.install_with_own_file(old, frontend=frontend)
                    code, output, ups = self.run_script(root, '--no-turn-profile')
                    self.assertEqual(code, 0, output)
                    self.assertTrue((root / '.env').read_text().startswith(old), 'a line changed')
                    self.assertEqual(list(root.glob('.env.bak-*')), [])
                    self.assertNotIn(SIGN_OUT, output)
                    self.assertIn('docker-compose.mine.yml', ups[0])
                    self.assertRegex((root / 'frontend' / '.env').read_text(), '(?m)^VITE_ENABLE_GOOGLE_STUN=false$')
                    self.assertIn('wrote frontend/.env', output)

    def test_the_front_door_from_the_shell_is_added(self):
        root = self.install(READY + OWN, frontend=None)
        code, output, ups = self.run_script(root, '--no-turn-profile', shell={
            'WABI_FRONT_DOOR': 'proxy', 'WABI_PROXY_DOMAIN': 'wabi.example'})
        self.assertEqual(code, 0, output)
        self.assertTrue((root / '.env').read_text().startswith(READY + OWN))
        self.assertEqual(self.values(root)['WABI_FRONT_DOOR'], 'proxy')
        self.assertIn('-f docker-compose.proxy.yml', ups[0])

    def test_a_server_that_holds_its_own_sign_in_key_is_not_stopped(self):
        # First boot makes data/wabi-server/jwt_secret, so .env has no such line.
        for name, env, key_file in (('own file', OWN, True), ('no data yet', OWN, False),
                                    ('WABI_JWT_KEY', OWN + f'WABI_JWT_KEY={SECRET}\n', False),
                                    ('an old example beside it', f'JWT_SECRET=replace_with_long_random_jwt_secret\n'
                                                                 f'WABI_JWT_KEY={SECRET}\n', False),
                                    # The server takes it, so this script does not stop it.
                                    ('an example in the other name', 'WABI_JWT_KEY=replace_with_long_random_jwt_secret\n', False)):
            for frontend in (None, 'X=1\n'):
                with self.subTest(name, frontend=frontend):
                    root = self.install(env, frontend=frontend)
                    if key_file:
                        (root / 'data/wabi-server/wabidb').mkdir(parents=True)
                        (root / 'data/wabi-server/wabidb/manifest').write_text('x')
                        (root / 'data/wabi-server/jwt_secret').write_text('q7' * 32)
                    code, output, ups = self.run_script(root)
                    self.assertEqual(code, 0, output)
                    self.assertIn('compose -f docker-compose.yml up -d --build wabi-server', ups)
                    self.assertNotIn(SIGN_OUT, output)
                    self.assert_lines_kept(root, env)

    def test_a_key_the_server_refuses_or_anybody_knows_still_stops_it(self):
        data = 'data/wabi-server/wabidb'
        for name, env, says in (('no key for the data', OWN, 'has data but no sign-in key'),
                                ('a public example', 'JWT_SECRET=replace_with_long_random_jwt_secret\n', 'JWT_SECRET must be set'),
                                ('the development key', 'WABI_JWT_KEY=dev-secret-change-in-production\n', 'WABI_JWT_KEY must be set')):
            with self.subTest(name):
                root = self.install(env)
                (root / data).mkdir(parents=True)
                (root / data / 'manifest').write_text('x')
                code, output, ups = self.run_script(root)
                self.assertEqual((code, ups), (1, []), output)
                self.assertIn(says, output)
                self.assert_lines_kept(root, env)

    def test_an_example_copied_on_windows_runs(self):
        # Compose reads it; bash takes a blank line with a CR for a command.
        old = (READY + '\n# a note\n\nWABI_MAX_BODY_SIZE=200000000\nWABI_MODE=authority\n').replace('\n', '\r\n')
        root = self.install(None, frontend=None)
        (root / '.env').write_bytes(old.encode())
        (root / 'bin' / 'docker').write_text(
            (root / 'bin' / 'docker').read_text() + 'printf "<%s>" "${WABI_MAX_BODY_SIZE:-}" > "$ROOT/size"\n')
        code, output, _ = self.run_script(root, '--no-turn-profile')
        self.assertEqual(code, 0, output)
        self.assertTrue((root / '.env').read_bytes().startswith(old.encode()))
        self.assertEqual((root / 'size').read_bytes(), b'<200000000>', 'Compose gets the CR')

    def test_a_setting_bash_would_swallow_on_windows_still_stops_it(self):
        old = (READY + '\nSTATE_OUTBOX_PATH=/data/outbox \n').replace('\n', '\r\n')
        root = self.install(None)
        (root / '.env').write_bytes(old.encode())
        code, output, ups = self.run_script(root, '--no-turn-profile')
        self.assertNotEqual(code, 0, output)
        self.assertEqual(ups, [])
        self.assertEqual((root / '.env').read_bytes(), old.encode())

    def test_words_of_an_earlier_version_do_not_stop_it(self):
        root = self.install(READY + 'WABI_MODE=normal\nWABI_RUNTIME=node\n', frontend=None)
        code, output, _ = self.run_script(root, '--no-turn-profile')
        self.assertEqual(code, 0, output)
        self.assert_lines_kept(root, 'WABI_MODE=normal\nWABI_RUNTIME=node\n')

    def test_compose_gets_a_tunnel_token_that_only_wabi_config_has(self):
        root = self.install(READY, wabi_config=f'CALLS=off\nCLOUDFLARE_TUNNEL_TOKEN={SECRET}\n', frontend=None)
        (root / 'bin' / 'docker').write_text(
            (root / 'bin' / 'docker').read_text() + 'printf "%s" "${CLOUDFLARE_TUNNEL_TOKEN:-}" > "$ROOT/token"\n')
        code, output, ups = self.run_script(root)
        self.assertEqual(code, 0, output)
        self.assertTrue(ups[-1].endswith('cloudflared-named'), ups)
        self.assertEqual((root / 'token').read_text(), SECRET)

    def test_a_missing_or_empty_env_is_still_written(self):
        for env in (None, ''):
            with self.subTest(env=env):
                root = self.install(env, frontend=None)
                code, output, _ = self.run_script(root, '--no-turn-profile')
                self.assertEqual(code, 0, output)
                self.assertGreater(len(self.values(root)['JWT_SECRET']), 32)
                self.assertNotIn('Kept from', output)


class ReconfigureTest(KeepsEnv):
    def reconfigure(self, env: str, *args, wabi_config: str | None = 'CALLS=external_turn\n', shell=None):
        root = self.install_with_own_file(env, wabi_config=wabi_config)
        code, output, ups = self.run_script(root, '--reconfigure', *args, shell=shell)
        self.assertEqual(code, 0, output)
        self.assertEqual([copy.read_text() for copy in root.glob('.env.bak-*')], [env])
        return root, output, ups

    def named(self, output: str, words: str) -> set:
        found = re.search(r'\[launch\] ' + words + r'[^:\n]*: ([^.\n]*)\.', output)
        self.assertIsNotNone(found, output)
        return set(re.split(r'[ ,]+', found.group(1)))

    def test_every_line_the_template_does_not_write_is_carried_over(self):
        for name, extra in (('direct', ''), ('proxy', PROXY)):
            with self.subTest(name):
                own = OWN + RELAY + MINE + extra
                root, output, ups = self.reconfigure(READY + 'WABI_JWT_KEY=' + 'k' * 40 + '\n' + own)
                self.assert_lines_kept(root, own)
                self.assertIn('docker-compose.mine.yml', ups[0])
                kept = self.named(output, 'Kept from the old .env')
                for key in re.findall(r'(?m)^(?:export )?(\w+)=', own.replace(PROXY, '')):
                    self.assertIn(key, kept)
                self.assertIn('JWT_SECRET', self.named(output, 'Written anew'))
                self.assertNotIn('JWT_SECRET', kept)
                self.assertNotIn(SIGN_OUT, output)

    def test_a_name_is_said_once(self):
        _, output, _ = self.reconfigure(READY + 'MY_A=1\nMY_B=2\nMY_A=3\n')
        self.assertIn('Kept from the old .env: MY_A, MY_B.', output)

    def test_a_second_run_adds_nothing(self):
        root, _, _ = self.reconfigure(READY + '\n' + OWN + '\n\n# last\n' + RELAY + PROXY)
        first = self.lines(root)
        code, output, _ = self.run_script(root, '--reconfigure')
        self.assertEqual(code, 0, output)
        changed = ('JWT_SECRET=', 'TURN_HMAC_KEY=')
        self.assertEqual([line for line in self.lines(root) if not line.startswith(changed)],
                         [line for line in first if not line.startswith(changed)])

    def test_a_line_bash_would_stumble_over_is_written_so_that_it_reads_the_same(self):
        cases = {
            'MY_NAME=our small server': "MY_NAME='our small server'",
            'MY_NAME=a;b&c # note': "MY_NAME='a;b&c' # note",
            "MY_NAME=it's here": 'MY_NAME="it\'s here"',
            'MY_NAME = spaced out': "MY_NAME='spaced out'",
            '  MY_NAME: colon': 'MY_NAME=colon',
            'MY_NAME=C:\\My Files\\wabi': "MY_NAME='C:\\My Files\\wabi'",
            'MY_NAME="two\nlines" # note': 'MY_NAME="two\nlines" # note',
            'MY_NAME=${PUBLIC_URL}/x': 'MY_NAME=${PUBLIC_URL}/x',
            'MY_NAME=pa$$word': 'MY_NAME=pa$$word',
            'MY_NAME= # empty': 'MY_NAME= # empty',
            'COMPOSE_FILE=docker-compose.yml;docker-compose.mine.yml': "COMPOSE_FILE='docker-compose.yml;docker-compose.mine.yml'",
        }
        for old, new in cases.items():
            with self.subTest(old):
                root, output, ups = self.reconfigure(READY + old + '\n')
                self.assertIn('\n' + new + '\n', (root / '.env').read_text())
                self.assertNotIn('Not kept', output)
                if 'COMPOSE' in old:
                    self.assertIn('-f docker-compose.yml -f docker-compose.mine.yml up', ups[0])
                # The next plain run reads the same file.
                self.assertEqual(self.run_script(root)[0], 0)

    def test_what_bash_cannot_read_is_named_and_never_run(self):
        marker = 'touch "$ROOT/ran"'
        for old, named in (('UID=1000', 'UID'), ('MY_NAME=$(' + marker + ')', 'MY_NAME'),
                           ('MY_NAME=`' + marker + '`', 'MY_NAME'), ('MY_NAME=${ZQ_NOT_SET}/x', 'MY_NAME'),
                           ("MY_NAME='never closed", 'MY_NAME'), (SECRET, 'line 3'), (SECRET + '=', 'line 3')):
            with self.subTest(old):
                root, output, _ = self.reconfigure(READY + old + '\nWABI_UPLOADS_DIR=/app/uploads\n')
                if not old.endswith('='):
                    self.assertRegex(output, r'Not kept from the old \.env: ' + re.escape(named) + r'\.')
                self.assertFalse((root / 'ran').exists())
                self.assert_lines_kept(root, 'WABI_UPLOADS_DIR=/app/uploads\n')

    def test_the_relay_lines_this_script_wrote_follow_the_new_address(self):
        env = READY + 'TURN_EXTERNAL_IP=203.0.113.5\nLAUNCH_CALL_RELAY_SWITCH={}\nWABI_TURN_ENABLED={}\nWABI_TURN_URI=turn:203.0.113.5:3478\n'
        for mark, enabled in (('on', 'true'), ('paused', 'false')):
            with self.subTest(mark):
                root, output, _ = self.reconfigure(env.format(mark, enabled), wabi_config=None,
                                                   shell={'TURN_EXTERNAL_IP': '203.0.113.6'})
                values = self.values(root)
                self.assertEqual((values['WABI_TURN_ENABLED'], values['WABI_TURN_URI']), ('true', 'turn:203.0.113.6:3478'))
                self.assertNotEqual(values['TURN_HMAC_KEY'], SECRET)
                self.assertIn('WABI_TURN_URI', self.named(output, 'Taken out'))

    def test_a_relay_the_operator_set_up_keeps_its_key(self):
        relay = RELAY.replace(f'WABI_TURN_SECRET={SECRET}\n', '')
        for old in (READY, READY.replace(f'TURN_HMAC_KEY={SECRET}', f'TURN_HMAC_KEY="{SECRET}"')):
            root, output, _ = self.reconfigure(old + relay)
            self.assert_lines_kept(root, relay)
            self.assertEqual(self.values(root)['TURN_HMAC_KEY'], SECRET)
            self.assertIn('TURN_HMAC_KEY', self.named(output, 'Kept from the old .env'))
            self.assertNotIn('TURN_HMAC_KEY', self.named(output, 'Written anew'))

    def test_a_relay_the_operator_switched_off_stays_off(self):
        relay = 'LAUNCH_CALL_RELAY_SWITCH=on\nWABI_TURN_ENABLED=false\nWABI_TURN_URI=turn:203.0.113.5:3478\n'
        root, output, _ = self.reconfigure(READY + 'TURN_EXTERNAL_IP=203.0.113.5\n' + relay, wabi_config=None,
                                           shell={'TURN_EXTERNAL_IP': '203.0.113.5'})
        self.assert_lines_kept(root, relay)

    def test_relay_lines_the_server_refuses_are_left_out(self):
        # Kept, they would stop this run after .env is written, and the server.
        for relay in ('WABI_TURN_ENABLED=maybe\n', 'WABI_TURN_ENABLED=true\n',
                      'WABI_TURN_ENABLED=true\nWABI_TURN_URI=turn:x y\n',
                      'WABI_TURN_ENABLED=true\nWABI_TURN_URI=turn:203.0.113.10:3478\nWABI_TURN_SECRET=\n'):
            with self.subTest(relay):
                root, output, _ = self.reconfigure(READY + relay)
                self.assertNotIn('WABI_TURN_ENABLED', self.values(root))
                self.assertIn('WABI_TURN_ENABLED', self.named(output, 'Not kept from the old .env, because the server refuses'))

    def test_a_shut_port_is_never_lost(self):
        for line, new in (('WPORT=3001\nWABI_PORT_OUT=127.0.0.1:${WPORT}', 'WABI_PORT_OUT=127.0.0.1:${WPORT}'),
                          ('WABI_PORT_OUT: 127.0.0.1:3001', 'WABI_PORT_OUT=127.0.0.1:3001')):
            with self.subTest(line):
                root, _, _ = self.reconfigure(READY + line + '\n')
                self.assert_lines_kept(root, new + '\n')
        self.stops(self.install(READY + 'WABI_PORT_OUT=127.0.0.1:${ZQ_NOT_SET}\n'), '--reconfigure', says='WABI_PORT_OUT')


if __name__ == '__main__':
    unittest.main()
