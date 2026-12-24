"""The scaling guide follows the same order, and calls its edge tier a sketch."""

import unittest

from front_door_files import ROOT
from test_front_door_docs import read, section

GUIDE = 'docs/deployment/DEPLOYMENT-SCALING-GUIDE.md'


class ScalingGuideTest(unittest.TestCase):
    def test_the_recommended_path(self):
        path = section(read(GUIDE), '## Recommended Path for Wabi')
        self.assertNotIn('Cloudflare DNS + proxy', path)
        self.assertNotIn('Pages', path)
        places = [path.index(word) for word in ('Caddyfile.proxy', 'RELAY_VPS_WIREGUARD', 'Private access', 'Cloudflare')]
        self.assertEqual(places, sorted(places))

    def test_the_edge_tier_is_not_built(self):
        text = read(GUIDE)
        part = text[text.index('## Scale 7'):text.index('## Scale 8')]
        self.assertIn('not built', part[:300])

    def test_the_old_design_points_to_the_current_order(self):
        self.assertIn('(../NETWORKING.md)', read('docs/deployment/IPV6-CGNAT-DESIGN.md')[:600])
        self.assertTrue((ROOT / 'docs' / 'NETWORKING.md').exists())


if __name__ == '__main__':
    unittest.main()
