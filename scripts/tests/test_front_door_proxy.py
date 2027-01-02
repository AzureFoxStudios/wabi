"""Wabi behind its own Caddy: Caddyfile.proxy and docker-compose.proxy.yml.

Text checks, and one class that asks a real Docker Compose where one is
installed. They cannot prove that Caddy gets a certificate for a real domain, or
that a call works through it.
"""

import pathlib
import re
import tempfile
import unittest

from front_door_files import ROOT, block, compose_command, compose_config, items

FILES = ['docker-compose.yml', 'docker-compose.proxy.yml']
PROXY_IP = '${WABI_EDGE_PREFIX:-10.213.47}.2'


def code_lines(text: str) -> str:
    return '\n'.join(line for line in text.splitlines() if not line.strip().startswith('#'))


class CaddyfileProxyTest(unittest.TestCase):
    def test_one_server_behind_one_domain(self):
        text = (ROOT / 'Caddyfile.proxy').read_text()
        self.assertIn('\n{$WABI_PROXY_DOMAIN} {', text)
        self.assertIn('request_body /api/upload*', text)
        self.assertEqual(re.findall(r'(?m)^[ \t]*reverse_proxy .*$', text),
                         ['    reverse_proxy {$WABI_UPSTREAM:wabi-server:3000}'])
        self.assertNotIn('cloudflare', text.lower())
        for word in ('X-Forwarded-For', 'trusted_proxies', 'rate_limit', 'includeSubDomains', 'preload'):
            self.assertNotIn(word, code_lines(text))

    def test_caddy_leaves_nosniff_to_wabi(self):
        # On a refused file it hides the refusal from an app at another address (browser_rules in app_router.rs).
        # Caddyfile.tunnel and .tunnel-edge still have it: the owner decides when they change.
        for name in ('Caddyfile.proxy', 'Caddyfile.example'):
            self.assertNotIn('"nosniff"', code_lines((ROOT / name).read_text()), name)

    def test_the_page_policy_is_the_tunnels_without_the_analytics_script(self):
        def policy(name):
            return re.search(r'(?m)^\s*Content-Security-Policy "(.*)"$', (ROOT / name).read_text()).group(1)
        # esm.sh: nothing loads from there any more; the owner decides when Caddyfile.tunnel changes.
        tunnel = policy('Caddyfile.tunnel').replace(' https://static.cloudflareinsights.com', '')
        self.assertEqual(policy('Caddyfile.proxy'), tunnel.replace(' https://esm.sh', ''))


class ComposeProxyTextTest(unittest.TestCase):
    def setUp(self):
        self.text = (ROOT / 'docker-compose.proxy.yml').read_text()

    def test_caddy_is_opt_in_and_has_no_extra_rights(self):
        caddy = block(self.text, 'caddy-proxy')
        self.assertEqual(items(block(caddy, 'profiles', 4)), ['proxy'])
        self.assertIn('user: "1000:1000"', caddy)
        for word in ('privileged', 'cap_add', 'network_mode', 'docker.sock'):
            self.assertNotIn(word, caddy.replace('ip_unprivileged_port_start', ''))
        self.assertEqual(re.findall(r'(?m)^      ([\w-]+):', block(caddy, 'networks', 4)), ['wabi-edge'])
        self.assertIn('${WABI_PROXY_DOMAIN:?', caddy)

    def test_the_server_is_open_on_this_machine_only(self):
        server = block(self.text, 'wabi-server')
        self.assertRegex(server, r'(?m)^    ports: !override$')
        ports = items(block(server, 'ports', 4))
        self.assertTrue(ports)
        for port in ports:
            self.assertTrue(port.startswith('127.0.0.1:'), port)

    def test_only_caddys_fixed_address_is_trusted(self):
        caddy, server = block(self.text, 'caddy-proxy'), block(self.text, 'wabi-server')
        self.assertIn(f'ipv4_address: {PROXY_IP}\n', caddy)
        self.assertIn(f'WABI_TRUSTED_PROXIES=${{WABI_TRUSTED_PROXIES:-{PROXY_IP}/32}}', server)
        # Without a fixed address of its own, Docker can hand the server Caddy's.
        self.assertIn('ipv4_address: ${WABI_EDGE_PREFIX:-10.213.47}.3\n', server)

    def test_the_folder_job_still_prepares_what_the_base_file_does(self):
        def folders(text):
            return set(re.search(r'chown 1000:1000 ([^"\]]+)', text).group(1).split())
        ours = folders(block(self.text, 'wabi-storage-init'))
        self.assertTrue(folders(block((ROOT / 'docker-compose.yml').read_text(), 'wabi-storage-init')) < ours)
        self.assertLessEqual({'/caddy-data', '/caddy-config'}, ours)


class ExistingInstallTest(unittest.TestCase):

    def test_certificates_are_never_committed(self):
        ignored = (ROOT / '.gitignore').read_text().splitlines()
        self.assertIn('data/caddy/', ignored)
        self.assertIn('data/caddy-config/', ignored)

    def test_the_example_says_what_the_trust_setting_does(self):
        text = (ROOT / '.env.example').read_text()
        values = re.findall(r'(?m)^# WABI_TRUSTED_PROXIES=(\S+)', text)
        self.assertTrue(values)
        for value in values:
            self.assertTrue(value.endswith('/32'), value)
        # Everything new is commented out, so a copied file changes nothing.
        self.assertNotRegex(text, r'(?m)^(WABI_FRONT_DOOR|WABI_PROXY_|WABI_EDGE_|WABI_TRUSTED|COMPOSE_)')


@unittest.skipIf(compose_command() is None, 'needs docker compose 2.24.4 or newer')
class ComposeReadsItTest(unittest.TestCase):
    def config(self, files=FILES, env_text='WABI_PROXY_DOMAIN=wabi.example\n', **kwargs):
        with tempfile.TemporaryDirectory() as folder:
            return compose_config(pathlib.Path(folder), files, ['proxy'], env_text, **kwargs)

    def server(self, env_text='WABI_PROXY_DOMAIN=wabi.example\n'):
        code, config, errors = self.config(env_text=env_text)
        self.assertEqual(code, 0, errors)
        return config, config['services']['wabi-server']

    def test_the_port_and_the_trusted_address(self):
        config, server = self.server()
        self.assertEqual([(p['host_ip'], p['published']) for p in server['ports']], [('127.0.0.1', '3001')])
        caddy = config['services']['caddy-proxy']['networks']['wabi-edge']['ipv4_address']
        self.assertEqual(server['environment']['WABI_TRUSTED_PROXIES'], f'{caddy}/32')
        self.assertNotEqual(server['networks']['wabi-edge']['ipv4_address'], caddy)

    def test_moving_the_network_moves_the_trust_with_it(self):
        config, server = self.server('WABI_PROXY_DOMAIN=wabi.example\nWABI_EDGE_PREFIX=192.0.2\n')
        self.assertEqual(server['environment']['WABI_TRUSTED_PROXIES'], '192.0.2.2/32')
        self.assertEqual(config['networks']['wabi-edge']['ipam']['config'], [{'subnet': '192.0.2.0/29'}])
        self.assertEqual(config['services']['caddy-proxy']['networks']['wabi-edge']['ipv4_address'], '192.0.2.2')

    def test_a_trust_line_the_operator_wrote_wins(self):
        _, server = self.server('WABI_PROXY_DOMAIN=wabi.example\nWABI_TRUSTED_PROXIES=192.0.2.9/32\n')
        self.assertEqual(server['environment']['WABI_TRUSTED_PROXIES'], '192.0.2.9/32')

    def test_no_domain_is_refused_with_the_reason(self):
        code, _, errors = self.config(env_text='')
        self.assertNotEqual(code, 0)
        self.assertIn('Set WABI_PROXY_DOMAIN in .env', errors)

    def test_the_base_file_alone_is_as_before(self):
        code, config, errors = self.config(files=FILES[:1], env_text='')
        self.assertEqual(code, 0, errors)
        server = config['services']['wabi-server']
        self.assertEqual([(p.get('host_ip'), p['published']) for p in server['ports']], [(None, '3001')])
        self.assertNotIn('WABI_TRUSTED_PROXIES', server['environment'])


if __name__ == '__main__':
    unittest.main()
