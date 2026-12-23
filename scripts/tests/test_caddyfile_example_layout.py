"""Caddyfile.example is for a Caddy installed on the machine. What its page policy
lets the app do was tried in a browser (docs/plans/2026-12-23-small-gaps.md)."""

import re
import unittest

from front_door_files import ROOT


class CaddyfileExampleTest(unittest.TestCase):
    def setUp(self):
        self.text = (ROOT / 'Caddyfile.example').read_text()
        self.code = '\n'.join(l for l in self.text.splitlines() if not l.strip().startswith('#'))

    def test_one_server_on_this_machine(self):
        self.assertEqual(re.findall(r'(?m)^[ \t]*reverse_proxy .*$', self.code), ['    reverse_proxy 127.0.0.1:3001'])
        self.assertNotIn('localhost:8080', self.text)
        self.assertNotIn('localhost:3000', self.text)
        self.assertIn('WABI_PORT_OUT=127.0.0.1:3001', self.text)

    def test_nothing_a_plain_caddy_refuses(self):
        self.assertNotIn('rate_limit', self.code)

    def test_no_analytics_script_and_only_what_call_sound_needs(self):
        self.assertNotIn('cloudflareinsights', self.text)
        policy = re.search(r'Content-Security-Policy "([^"]*)"', self.code).group(1)
        scripts = next(part.split() for part in policy.split(';') if part.split()[0] == 'script-src')
        self.assertIn("'wasm-unsafe-eval'", scripts)
        # Allowed only by hand, for STEP and IGES drawings; the file says so.
        self.assertNotIn("'unsafe-eval'", scripts)
        self.assertIn("'unsafe-eval'", self.text)
        self.assertIn('cloudflareinsights', (ROOT / 'Caddyfile.tunnel').read_text())


if __name__ == '__main__':
    unittest.main()
