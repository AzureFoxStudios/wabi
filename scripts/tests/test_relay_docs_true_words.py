"""docker-compose.yml starts without a relay key, as the deploy guide says."""

import pathlib
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]


class DeploySkillTest(unittest.TestCase):
    def test_turn_hmac_key_is_not_needed_for_compose_to_parse(self):
        # The compose file is what makes that true.
        compose = (ROOT / 'docker-compose.yml').read_text()
        self.assertIn('TURN_HMAC_KEY=${TURN_HMAC_KEY:-}', compose)


if __name__ == '__main__':
    unittest.main()
