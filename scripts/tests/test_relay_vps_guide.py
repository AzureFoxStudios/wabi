"""The guide for a home server behind a rented relay. It cannot prove that the
steps work on a real rented machine, or that a beginner can follow them."""

import re
import unittest

from front_door_files import ROOT


class RelayGuideTest(unittest.TestCase):
    def setUp(self):
        self.text = (ROOT / 'docs' / 'deployment' / 'RELAY_VPS_WIREGUARD.md').read_text()
        self.flat = ' '.join(self.text.split())
        self.blocks = re.findall(r'```(\w+)\n(.*?)```', self.text, re.S)

    def test_the_settings_fit_together(self):
        relay = re.search(r'Address = ([\d.]+)/24\nListenPort', self.text).group(1)
        home = re.search(r'Address = ([\d.]+)/24\nPrivateKey', self.text).group(1)
        self.assertIn(f'WABI_PORT_OUT={home}:3001\n', self.text)
        self.assertIn(f'WABI_TRUSTED_PROXIES={relay}/32\n', self.text)
        self.assertEqual(set(re.findall(r'WABI_UPSTREAM=([\d.]+:\d+)', self.text)), {f'{home}:3001'})
        # Each side lets only the other's one address through the link.
        self.assertEqual(set(re.findall(r'AllowedIPs = (\S+)', self.text)), {f'{relay}/32', f'{home}/32'})
        for word in ('Caddyfile.proxy', 'WABI_PROXY_DOMAIN', 'TURN_EXTERNAL_IP', 'WABI_TURN_URI', 'WABI_TURN_SECRET',
                     'WABI_TURN_ENABLED=true'):
            self.assertIn(word, self.text)

    def test_the_home_machine_does_not_get_the_proxy_file(self):
        for _, code in self.blocks:
            self.assertNotIn('docker-compose.proxy.yml', code)

    def test_the_relay_reaches_one_port_at_home(self):
        # INPUT alone would leave every port that Docker opens in reach.
        self.assertEqual(self.text.count('iptables -t mangle -I PREROUTING -i %i'), 2)
        for rule in re.findall(r'PostUp = (.+)', self.text):
            self.assertIn('PostDown = ' + rule.replace(' -I ', ' -D '), self.text)

    def test_ssh_stays_open(self):
        self.assertLess(self.text.index('ufw allow OpenSSH'), self.text.index('ufw enable'))

    def test_true_words_about_what_it_hides(self):
        for word in ('link preview', 'VITE_TURN_SERVER', 'hosting company', 'costs money'):
            self.assertIn(word, self.flat)
        self.assertRegex(self.flat, r'encryption is experimental')
        for word in ('fully hides', 'completely hidden', 'hides your home address', 'nobody can see', 'secure relay'):
            self.assertNotIn(word, self.flat.lower())


if __name__ == '__main__':
    unittest.main()
