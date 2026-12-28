"""The Cloudflare tunnel is the last choice, and a public quick tunnel starts only
when it is named. Text checks, and one with a real Compose where there is one."""

import pathlib
import tempfile
import unittest

from front_door_files import ROOT, block, compose_command, compose_config, items


class TunnelProfileTest(unittest.TestCase):
    def setUp(self):
        self.compose = (ROOT / 'docker-compose.yml').read_text()

    def profiles(self, service):
        return items(block(block(self.compose, service), 'profiles', 4))

    def test_the_rest_of_the_tunnel_is_as_before(self):
        caddy = block(self.compose, 'caddy-tunnel')
        self.assertEqual(items(block(caddy, 'ports', 4)), ['127.0.0.1:8088:8088'])

    @unittest.skipIf(compose_command() is None, 'needs docker compose 2.24.4 or newer')
    def test_what_compose_would_start(self):
        for profiles, connectors in ((['tunnel'], {'cloudflared-named'}),
                                     (['tunnel', 'tunnel-named'], {'cloudflared-named'}),
                                     (['tunnel', 'tunnel-quick'], {'cloudflared-named', 'cloudflared-quick'}),
                                     ([], set())):
            with self.subTest(profiles=profiles), tempfile.TemporaryDirectory() as folder:
                code, config, errors = compose_config(pathlib.Path(folder), ['docker-compose.yml'], profiles)
                self.assertEqual(code, 0, errors)
                self.assertEqual({s for s in config['services'] if s.startswith('cloudflared')}, connectors)


if __name__ == '__main__':
    unittest.main()
