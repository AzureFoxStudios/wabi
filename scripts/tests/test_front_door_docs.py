"""The guides show the front doors in the owner's order and say truthfully what
each one does. Text checks; whether a beginner understands them is for a person."""

import re
import unittest

from front_door_files import ROOT


def read(name):
    return (ROOT / name).read_text()


def section(text, heading):
    level = heading.split(' ')[0]
    start = text.index(f'\n{heading}\n')
    end = re.search(rf'\n#{{1,{len(level)}}} ', text[start + 1 + len(heading):])
    return text[start:start + 1 + len(heading) + end.start()] if end else text[start:]


class FrontDoorOrderTest(unittest.TestCase):
    def test_proxy_then_relay_then_cloudflare(self):
        for name, last in (('docs/NETWORKING.md', '4. **Cloudflare tunnel**'),
                           ('docs/deployment/FRESH_INSTALL.md', '\n### Cloudflare Tunnel')):
            text = read(name)
            places = [text.index(word) for word in ('docker-compose.proxy.yml', 'RELAY_VPS_WIREGUARD', last)]
            self.assertEqual(places, sorted(places), name)

    def test_what_replaces_cloudflare(self):
        part = section(read('docs/NETWORKING.md'), '### What Cloudflare was doing for free, and what replaces it')
        for word in ('flood', 'home address', 'link preview', 'VITE_TURN_SERVER', 'hosting company', 'experimental',
                     'every visitor as one address'):
            self.assertIn(word, ' '.join(part.split()))

    def test_moving_is_by_hand(self):
        part = section(read('docs/NETWORKING.md'), '### Moving a server off the Cloudflare tunnel by hand')
        for word in ('/32', 'BACKUP_AND_RECOVERY.md', 'DNS only', 'lock file'):
            self.assertIn(word, part)

    def test_no_command_starts_a_tunnel_by_its_short_name(self):
        for name in ('docs/deployment/FRESH_INSTALL.md', 'docs/NETWORKING.md', 'docs/deployment/INSTALL.md',
                     'docs/deployment/DEPLOYMENT-SCALING-GUIDE.md', 'docker-compose.yml'):
            self.assertNotRegex(read(name), r'--profile tunnel up')

    def test_every_guide_example_trusts_one_address(self):
        for name in ('docs/deployment/FRESH_INSTALL.md', 'docs/deployment/INSTALL.md',
                     'docs/deployment/RELAY_VPS_WIREGUARD.md', 'Caddyfile.example', '.env.example'):
            for value in re.findall(r'WABI_TRUSTED_PROXIES=([\d.:a-f/]+)', read(name)):
                self.assertTrue(value.endswith('/32'), f'{name}: {value}')

    def test_the_status_page_names_it_and_says_what_was_not_tried(self):
        line = next(l for l in read('docs/PROJECT_STATUS.md').splitlines() if 'Hosting without Cloudflare' in l)
        for word in ('docker-compose.proxy.yml', 'Not tried'):
            self.assertIn(word, line)

    def test_links_in_the_new_texts_exist(self):
        for name in ('docs/NETWORKING.md', 'docs/deployment/FRESH_INSTALL.md', 'docs/deployment/RELAY_VPS_WIREGUARD.md',
                     'docs/deployment/DEPLOYMENT-SCALING-GUIDE.md', 'docs/deployment/TURN_SETUP.md', 'README.md'):
            for target, anchor in re.findall(r'\]\((?!https?:)([^)#\s]*)(#[^)\s]*)?\)', read(name)):
                path = (ROOT / name).parent / target if target else ROOT / name
                self.assertTrue(path.exists(), f'{name}: {target}')
                if anchor and path.suffix == '.md':
                    slugs = {re.sub(r'[^\w\- ]', '', h.lower()).replace(' ', '-')
                             for h in re.findall(r'(?m)^#+ (.+)$', path.read_text())}
                    self.assertIn(anchor[1:], slugs, f'{name}: {target}{anchor}')


if __name__ == '__main__':
    unittest.main()
