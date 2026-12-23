"""The opt-in tunnel set-up that shows Wabi each visitor's own address. It cannot
prove that Cloudflare sends Cf-Connecting-Ip."""

import pathlib
import tempfile
import unittest

from front_door_files import ROOT, block, compose_command, compose_config, items

FILES = ['docker-compose.yml', 'docker-compose.tunnel-edge.yml']


class TunnelEdgeTest(unittest.TestCase):
    def setUp(self):
        self.text = (ROOT / 'docker-compose.tunnel-edge.yml').read_text()

    def test_the_caddyfile_differs_in_one_line(self):
        # Nothing loads from esm.sh any more; the owner decides when it leaves Caddyfile.tunnel.
        plain = (ROOT / 'Caddyfile.tunnel').read_text().replace(' https://esm.sh;', ';').splitlines()
        edge = (ROOT / 'Caddyfile.tunnel-edge').read_text().splitlines()
        self.assertEqual(len(plain), len(edge))
        differ = [(a.strip(), b.strip()) for a, b in zip(plain, edge) if a != b]
        self.assertEqual(len(differ), 1)
        # Caddyfile.tunnel serves running installs and is never edited.
        self.assertEqual(differ[0][0], 'header_up X-Forwarded-For {http.request.remote.host}')
        self.assertTrue(differ[0][1].startswith('header_up X-Forwarded-For {http.request.header.Cf-Connecting-Ip}'))
        self.assertIn('static.cloudflareinsights.com', '\n'.join(plain))

    def test_nothing_but_the_tunnel_reaches_its_caddy(self):
        caddy = block(self.text, 'caddy-tunnel')
        self.assertIn('ports: !reset', caddy)
        self.assertNotIn('default', caddy)
        self.assertIn('ipv4_address: ${WABI_TUNNEL_EDGE_PREFIX:-10.213.48}.2\n', caddy)
        for service in ('wabi-server', 'cloudflared-named', 'cloudflared-quick'):
            self.assertIn('ipv4_address: ', block(self.text, service), f'{service} could be given Caddy\'s address')

    def test_one_trusted_address_and_a_shut_port(self):
        server = block(self.text, 'wabi-server')
        self.assertIn('WABI_TRUSTED_PROXIES=${WABI_TRUSTED_PROXIES:-${WABI_TUNNEL_EDGE_PREFIX:-10.213.48}.2/32}', server)
        for port in items(block(server, 'ports', 4)):
            self.assertTrue(port.startswith('127.0.0.1:'), port)

    @unittest.skipIf(compose_command() is None, 'needs docker compose 2.24.4 or newer')
    def test_what_compose_makes_of_it(self):
        with tempfile.TemporaryDirectory() as folder:
            code, config, errors = compose_config(pathlib.Path(folder), FILES, ['tunnel', 'tunnel-named'])
        self.assertEqual(code, 0, errors)
        caddy, server = config['services']['caddy-tunnel'], config['services']['wabi-server']
        self.assertFalse(caddy.get('ports'))
        self.assertEqual([v['source'].rsplit('/', 1)[-1] for v in caddy['volumes']], ['Caddyfile.tunnel-edge'])
        self.assertEqual(list(caddy['networks']), ['wabi-tunnel-edge'])
        self.assertEqual([p['host_ip'] for p in server['ports']], ['127.0.0.1'])
        self.assertEqual(server['environment']['WABI_TRUSTED_PROXIES'],
                         caddy['networks']['wabi-tunnel-edge']['ipv4_address'] + '/32')
        addresses = [s['networks']['wabi-tunnel-edge']['ipv4_address'] for s in config['services'].values()
                     if 'wabi-tunnel-edge' in s.get('networks', {})]
        self.assertEqual(len(addresses), len(set(addresses)))


if __name__ == '__main__':
    unittest.main()
