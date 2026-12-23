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

    def test_the_quick_tunnel_needs_its_own_profile(self):
        self.assertEqual(self.profiles('cloudflared-quick'), ['tunnel-quick'])
        self.assertEqual(self.profiles('cloudflared-named'), ['tunnel', 'tunnel-named'])
        self.assertEqual(self.profiles('caddy-tunnel'), ['tunnel'])

    def test_the_rest_of_the_tunnel_is_as_before(self):
        caddy = block(self.compose, 'caddy-tunnel')
        self.assertEqual(items(block(caddy, 'ports', 4)), ['127.0.0.1:8088:8088'])
        self.assertIn('./Caddyfile.tunnel:/etc/caddy/Caddyfile:ro,z', caddy)
        launch = (ROOT / 'scripts' / 'launch.sh').read_text()
        self.assertIn('--profile tunnel --profile tunnel-named up -d --build --remove-orphans caddy-tunnel cloudflared-named', launch)
        self.assertIn('--profile tunnel --profile tunnel-quick up -d --build --remove-orphans caddy-tunnel cloudflared-quick', launch)

    def test_the_templates_say_it_comes_last(self):
        for name in ('.env.example', 'wabi.config.example'):
            self.assertIn('last choice', (ROOT / name).read_text(), name)
        self.assertNotIn('localhost:8080', (ROOT / 'wabi.config.example').read_text())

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
