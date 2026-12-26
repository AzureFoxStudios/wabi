"""WABI_FRONT_DOOR=proxy in scripts/launch.sh, and what deploy-clean.sh makes of it.

These run the real scripts in a temporary install with a stand-in docker that
records its arguments. They cannot prove what a real Compose or Caddy does.
"""

import os
import pathlib
import re
import shutil
import subprocess
import tempfile
import unittest

from front_door_files import ROOT

SHUT = '''services:
  wabi-server:
    environment:
      TURN_HMAC_KEY: {secret}
    ports:
      - mode: ingress
        host_ip: 127.0.0.1
        target: 3000
        published: "3001"
        protocol: tcp
    restart: unless-stopped
  caddy-proxy:
    ports:
      - mode: ingress
        target: 80
        published: "80"
networks:
  default: {{}}
'''
# What Compose 2.24.2 made of the same files: it skipped `!override`.
OPEN = SHUT.replace('    ports:\n      - mode: ingress\n        host_ip',
                    '    ports:\n      - mode: ingress\n        target: 3000\n        published: "3001"\n'
                    '      - mode: ingress\n        host_ip', 1)
SECRET = 'zq-secret-word-for-tests-0123456789'
READY = ('JWT_SECRET=' + SECRET + '\nTURN_HMAC_KEY=' + SECRET + '\n')
PROXY = 'WABI_FRONT_DOOR=proxy\nWABI_PROXY_DOMAIN=wabi.example\n'


class Install(unittest.TestCase):
    def install(self, env_text: str | None = READY, wabi_config: str | None = None, frontend: str | None = 'X=1\n',
                config: str = SHUT) -> pathlib.Path:
        root = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, root)
        shutil.copytree(ROOT / 'scripts' / 'lib', root / 'scripts' / 'lib')
        for name in ('launch.sh', 'deploy-clean.sh'):
            shutil.copy(ROOT / 'scripts' / name, root / 'scripts' / name)
        for name in ('docker-compose.yml', 'docker-compose.proxy.yml', 'docker-compose.tunnel-edge.yml'):
            if (ROOT / name).exists():
                shutil.copy(ROOT / name, root / name)
        (root / 'frontend').mkdir()
        if frontend is not None:
            (root / 'frontend' / '.env').write_text(frontend)
        if env_text is not None:
            (root / '.env').write_text(env_text)
        if wabi_config is not None:
            (root / 'wabi.config').write_text(wabi_config)
        (root / 'bin').mkdir()
        (root / 'config.yml').write_text(config.format(secret=SECRET))
        (root / 'bin' / 'docker').write_text(
            '#!/usr/bin/env bash\nprintf "%s\\n" "$*" >> "$ROOT/calls"\n'
            '[[ " $* " != *" config "* ]] || cat "$ROOT/config.yml"\n')
        (root / 'bin' / 'docker').chmod(0o755)
        return root

    def run_script(self, root: pathlib.Path, *args: str, script: str = 'launch.sh', shell: dict | None = None):
        env = {k: v for k, v in os.environ.items()
               if not k.startswith(('WABI_', 'COMPOSE_', 'TURN_', 'USE_', 'TUNNEL_', 'CLOUDFLARE_', 'PROFILE_',
                                    'LAUNCH_', 'SFU_', 'LIVEKIT_', 'VITE_', 'STATE_', 'WEBHOOK_'))}
        env.update({'PATH': f'{root / "bin"}{os.pathsep}{env["PATH"]}', 'ROOT': str(root),
                    'WABI_CONTAINER_RUNTIME': 'docker', 'TURN_EXTERNAL_IP': '127.0.0.1'})
        env.update(shell or {})
        (root / 'calls').write_text('')
        done = subprocess.run(['bash', str(root / 'scripts' / script), *args], cwd=root, env=env,
                              capture_output=True, text=True, stdin=subprocess.DEVNULL, timeout=60)
        output = done.stdout + done.stderr
        self.assertNotIn(SECRET, output, 'a secret is in the output')
        ups = [c for c in (root / 'calls').read_text().splitlines() if ' up ' in c]
        return done.returncode, output, ups

    def files(self, root: pathlib.Path) -> dict:
        return {str(p.relative_to(root)): p.read_bytes() for p in root.rglob('*')
                if p.is_file() and p.name != 'calls'}

    def stops(self, root, *args, says: str, **kwargs):
        before = self.files(root)
        code, output, ups = self.run_script(root, *args, **kwargs)
        self.assertEqual(code, 1, output)
        self.assertIn(says, output)
        self.assertEqual(ups, [])
        self.assertEqual(self.files(root), before, 'a stopped run changed files')
        return output

    def values(self, root) -> dict:
        return dict(re.findall(r'(?m)^(\w+)=(.*)$', (root / '.env').read_text()))


class DirectTest(Install):
    def test_nothing_set_uses_only_the_base_file(self):
        root = self.install()
        code, output, ups = self.run_script(root, '--no-turn-profile')
        self.assertEqual(code, 0, output)
        self.assertEqual(ups, ['compose -f docker-compose.yml up -d --build wabi-server'])
        self.assertNotIn('WABI_FRONT_DOOR', (root / '.env').read_text())
        self.assertIn('Front door: direct', output)

    def test_a_first_run_without_wabi_config_works(self):
        root = self.install(env_text=None, frontend=None)
        code, output, ups = self.run_script(root, '--no-turn-profile')
        self.assertEqual(code, 0, output)
        self.assertEqual(len(ups), 1)
        self.assertNotIn('FRONT_DOOR', (root / '.env').read_text())
        self.assertEqual(list(root.glob('.env.bak-*')), [])

    def test_the_script_never_writes_direct_by_itself(self):
        self.assertNotIn('WABI_FRONT_DOOR=direct', (ROOT / 'scripts' / 'launch.sh').read_text().replace(
            'WABI_FRONT_DOOR=direct|proxy', ''))


class ProxyTest(Install):
    UPS = ['compose -f docker-compose.yml -f docker-compose.proxy.yml up -d --build wabi-server',
           'compose -f docker-compose.yml -f docker-compose.proxy.yml --profile proxy up -d --no-deps '
           '--force-recreate caddy-proxy']

    def test_proxy_in_env(self):
        root = self.install(READY + PROXY)
        code, output, ups = self.run_script(root, '--no-turn-profile')
        self.assertEqual(code, 0, output)
        self.assertEqual(ups, self.UPS)
        self.assertIn('127.0.0.1:3001', output)
        self.assertIn('COMPOSE_PROFILES=proxy', output)

    def test_the_relay_step_names_the_proxy_file_too(self):
        # Its --remove-orphans would otherwise take Caddy away.
        code, output, ups = self.run_script(self.install(READY + PROXY))
        self.assertEqual(code, 0, output)
        coturn = [up for up in ups if up.endswith('coturn')]
        self.assertEqual(len(coturn), 1)
        self.assertIn('-f docker-compose.proxy.yml', coturn[0])

    def test_a_choice_from_the_shell_is_kept_for_the_next_run_and_the_update_script(self):
        root = self.install(env_text=None, frontend=None)
        code, output, ups = self.run_script(root, '--no-turn-profile', shell={
            'WABI_FRONT_DOOR': 'proxy', 'WABI_PROXY_DOMAIN': 'wabi.example'})
        self.assertEqual(code, 0, output)
        self.assertEqual(ups, self.UPS)
        self.assertEqual(self.values(root)['FRONTEND_URL'], 'https://wabi.example')
        self.assertEqual(self.run_script(root, '--no-turn-profile')[2], self.UPS)
        code, output, ups = self.run_script(root, '--no-prune-images', script='deploy-clean.sh')
        self.assertEqual(code, 0, output)
        self.assertEqual(ups, ['compose -f docker-compose.yml -f docker-compose.proxy.yml '
                               'up -d --build --remove-orphans wabi-server'])

    def test_wabi_config_with_domain_alone(self):
        root = self.install(wabi_config='DOMAIN=https://wabi.example/\nFRONT_DOOR=proxy\nCALLS=off\n')
        code, output, ups = self.run_script(root)
        self.assertEqual(code, 0, output)
        self.assertEqual(ups, self.UPS)
        self.assertEqual(self.values(root)['WABI_PROXY_DOMAIN'], 'wabi.example')
        self.assertEqual(self.values(root)['WABI_FRONT_DOOR'], 'proxy')

    def test_compose_file_in_env_counts_as_the_proxy(self):
        lines = 'COMPOSE_FILE=docker-compose.yml:docker-compose.proxy.yml\nCOMPOSE_PROFILES=proxy\nWABI_PROXY_DOMAIN=wabi.example\n'
        root = self.install(READY + lines)
        code, output, ups = self.run_script(root, '--no-turn-profile')
        self.assertEqual(code, 0, output)
        self.assertEqual(ups, self.UPS)
        self.assertNotIn('Do not run plain', output)
        root = self.install(READY + lines)
        code, output, ups = self.run_script(root, '--no-prune-images', script='deploy-clean.sh')
        self.assertEqual(code, 0, output)
        self.assertIn('-f docker-compose.proxy.yml', ups[0])

    def test_reconfigure_keeps_the_port_shut_and_a_copy(self):
        old = READY + PROXY + 'WABI_EDGE_PREFIX=192.0.2\nMY_OWN_LINE=kept-in-the-copy\n'
        root = self.install(old)
        code, output, ups = self.run_script(root, '--reconfigure', '--no-turn-profile')
        self.assertEqual(code, 0, output)
        self.assertEqual(ups, self.UPS)
        values = self.values(root)
        self.assertEqual((values['WABI_FRONT_DOOR'], values['WABI_PROXY_DOMAIN'], values['WABI_EDGE_PREFIX']),
                         ('proxy', 'wabi.example', '192.0.2'))
        copies = list(root.glob('.env.bak-*'))
        self.assertEqual(len(copies), 1)
        self.assertEqual(copies[0].read_text(), old)
        self.assertEqual(copies[0].stat().st_mode & 0o077, 0, 'others can read the copy')
        self.assertIn(copies[0].name, output)
        self.assertEqual(len(list((root / 'frontend').glob('.env.bak-*'))), 1)

    def test_reconfigure_keeps_a_port_that_names_an_address(self):
        old = READY + 'WABI_PORT_OUT=192.0.2.2:3001\nWABI_TRUSTED_PROXIES=192.0.2.1/32\n'
        root = self.install(old)
        code, output, _ = self.run_script(root, '--reconfigure', '--no-turn-profile')
        self.assertEqual(code, 0, output)
        self.assertEqual(self.values(root)['WABI_PORT_OUT'], '192.0.2.2:3001')
        self.assertEqual(self.values(root)['WABI_TRUSTED_PROXIES'], '192.0.2.1/32')
        # A plain port number stays too: the server would move to port 3001.
        root = self.install(READY + 'WABI_PORT_OUT=4000 # note 10:30\n')
        self.assertEqual(self.run_script(root, '--reconfigure', '--no-turn-profile')[0], 0)
        self.assertEqual(self.values(root)['WABI_PORT_OUT'], '4000 # note 10:30')

    def test_a_rewrite_keeps_the_key_the_database_needs(self):
        # Without it the server refuses to start.
        root_key = 'ab' * 32
        old = f'WABIDB_ROOT_KEY={root_key}\nWABI_JWT_KEY={SECRET}\n' + PROXY
        for args in ((), ('--reconfigure',)):
            with self.subTest(args=args):
                root = self.install(old, frontend=None)
                code, output, _ = self.run_script(root, '--no-turn-profile', *args)
                self.assertEqual(code, 0, output)
                self.assertEqual(self.values(root)['WABIDB_ROOT_KEY'], root_key)
                self.assertEqual(self.values(root)['WABI_JWT_KEY'], SECRET)
                self.assertNotIn(root_key, output)
        self.stops(self.install('WABIDB_ROOT_KEY="ab$X"\n'), '--reconfigure', says='WABIDB_ROOT_KEY')

    def test_a_rewrite_keeps_the_rented_relays_call_relay(self):
        relay = f'WABI_TURN_ENABLED=true\nWABI_TURN_URI=turn:203.0.113.10:3478\nWABI_TURN_SECRET={SECRET}\n'
        root = self.install(READY + 'WABI_PORT_OUT=192.0.2.2:3001\n' + relay, 'CALLS=external_turn\n')
        code, output, _ = self.run_script(root, '--reconfigure')
        self.assertEqual(code, 0, output)
        for line in relay.splitlines():
            self.assertIn(line, (root / '.env').read_text().splitlines())

    def test_a_shut_port_stays_shut_however_the_line_is_written(self):
        for line in ('WABI_PORT_OUT=127.0.0.1:${WPORT:-3001}', 'export WABI_PORT_OUT=127.0.0.1:3001',
                     'WABI_PORT_OUT="127.0.0.1:3001" # mine'):
            with self.subTest(line):
                root = self.install(READY + line + '\n')
                code, output, _ = self.run_script(root, '--reconfigure', '--no-turn-profile')
                self.assertEqual(code, 0, output)
                self.assertRegex((root / '.env').read_text(), r'WABI_PORT_OUT=127\.0\.0\.1:')

    def test_windows_line_endings(self):
        text = (READY + PROXY + 'WABI_EDGE_PREFIX=192.0.2\nWABI_PORT_OUT=127.0.0.1:3001\n').replace('\n', '\r\n')
        for script, args in (('launch.sh', ('--no-turn-profile',)), ('launch.sh', ('--reconfigure', '--no-turn-profile')),
                             ('deploy-clean.sh', ('--no-prune-images',))):
            with self.subTest(script, args=args):
                root = self.install(None)
                (root / '.env').write_bytes(text.encode())
                code, output, ups = self.run_script(root, *args, script=script)
                self.assertEqual(code, 0, output)
                self.assertIn('-f docker-compose.proxy.yml', ups[0])

    def test_what_stops_the_script_before_it_writes(self):
        for name, env_text, config, shell, says in (
                ('no domain', 'WABI_FRONT_DOOR=proxy\n', None, {}, 'Set WABI_PROXY_DOMAIN in .env'),
                ('unknown word', 'WABI_FRONT_DOOR=prxy\nWABI_PROXY_DOMAIN=wabi.example\n', None, {}, 'neither proxy nor direct'),
                ('unsure line', 'export WABI_FRONT_DOOR=proxy\nWABI_PROXY_DOMAIN=wabi.example\n', None, {}, 'more than one way'),
                ('two domains', PROXY, 'DOMAIN=other.example\n', {}, 'WABI_PROXY_DOMAIN and WABI_DOMAIN disagree'),
                ('a URL', 'WABI_FRONT_DOOR=proxy\nWABI_PROXY_DOMAIN=https://wabi.example\n', None, {}, 'domain name alone'),
                ('an IP', 'WABI_FRONT_DOOR=proxy\nWABI_PROXY_DOMAIN=192.0.2.1\n', None, {}, 'domain name alone'),
                ('shell says other', PROXY, None, {'WABI_FRONT_DOOR': 'direct'}, 'differs from the one'),
                ('two front doors', 'WABI_FRONT_DOOR=direct\nCOMPOSE_FILE=docker-compose.yml:docker-compose.proxy.yml\n',
                 None, {}, 'says direct, but COMPOSE_FILE'),
                ('both set-ups', PROXY + 'COMPOSE_FILE=docker-compose.yml:docker-compose.tunnel-edge.yml\n',
                 None, {}, 'not both')):
            for args in ((), ('--reconfigure',)):
                with self.subTest(name, args=args):
                    self.stops(self.install(READY + env_text, wabi_config=config), *args, says=says, shell=shell)

    def test_an_older_compose_that_leaves_the_port_open_starts_nothing(self):
        for script in ('launch.sh', 'deploy-clean.sh'):
            with self.subTest(script):
                code, output, ups = self.run_script(self.install(READY + PROXY, config=OPEN), script=script)
                self.assertEqual(code, 1, output)
                self.assertEqual(ups, [])
                self.assertIn('2.24.4', output)

    def test_an_old_trust_line_is_pointed_out(self):
        root = self.install(READY + PROXY + 'WABI_TRUSTED_PROXIES=192.0.2.9/32\n')
        self.assertIn('does not name this Caddy', self.run_script(root)[1])
        root = self.install(READY + PROXY + 'WABI_TRUSTED_PROXIES=192.0.2.9/32, 10.213.47.2\n')
        self.assertNotIn('does not name this Caddy', self.run_script(root)[1])

    def test_going_back_to_direct_through_wabi_config(self):
        root = self.install(READY + PROXY, wabi_config='FRONT_DOOR=direct\nCALLS=off\n')
        code, output, ups = self.run_script(root)
        self.assertEqual(code, 0, output)
        self.assertEqual(ups, ['compose -f docker-compose.yml up -d --build wabi-server'])
        self.assertEqual(self.values(root)['WABI_FRONT_DOOR'], 'direct')
        self.assertEqual(len(list(root.glob('.env.bak-*'))), 1, 'a changed line has no copy')


class DeployCleanTest(Install):
    def test_nothing_set_is_as_before(self):
        root = self.install()
        code, output, ups = self.run_script(root, '--no-prune-images', script='deploy-clean.sh')
        self.assertEqual(code, 0, output)
        self.assertEqual(ups, ['compose -f docker-compose.yml up -d --build --remove-orphans wabi-server'])
        self.assertNotIn('Front door', output)

    def test_a_line_it_cannot_use_leaves_the_running_server_alone(self):
        self.stops(self.install(READY + 'WABI_FRONT_DOOR=prxy\n'), script='deploy-clean.sh', says='neither proxy nor direct')

    def test_the_tunnel_edge_file_is_kept(self):
        root = self.install(READY + 'COMPOSE_FILE=docker-compose.yml:docker-compose.tunnel-edge.yml\n')
        code, output, ups = self.run_script(root, '--no-prune-images', script='deploy-clean.sh')
        self.assertEqual(code, 0, output)
        self.assertIn('-f docker-compose.tunnel-edge.yml', ups[0])


class WordsTest(unittest.TestCase):
    def test_the_help_and_the_template_name_the_switch(self):
        text = (ROOT / 'scripts' / 'launch.sh').read_text()
        self.assertIn('WABI_FRONT_DOOR=direct|proxy', text)
        self.assertIn('WABI_PROXY_DOMAIN=<domain>', text)
        template = (ROOT / 'wabi.config.example').read_text()
        self.assertLess(template.index('# FRONT_DOOR=proxy'), template.index('USE_TUNNEL_PROFILE=auto'))
        self.assertNotRegex(template, r'(?m)^FRONT_DOOR=')


if __name__ == '__main__':
    unittest.main()
