"""Caddyfile.example is for a Caddy installed on the machine. It cannot prove that
the app loads without 'unsafe-eval'; the file warns about that."""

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

    def test_no_analytics_script_and_a_warning_about_the_policy(self):
        self.assertNotIn('cloudflareinsights', self.text)
        self.assertIn('unsafe-eval', self.text)
        self.assertIn('Starting Wabi', self.text)
        self.assertNotIn('unsafe-eval', self.code)
        self.assertIn('cloudflareinsights', (ROOT / 'Caddyfile.tunnel').read_text())


if __name__ == '__main__':
    unittest.main()
