"""The relay documents say only what the scripts and the relay really do.

f3c-launch-relay-rules-in-one-file and its neighbours changed what the setup
scripts do with the call relay, and the relay's own configuration refuses more
addresses than it used to. Several documents still described the older
behaviour. Each test here names the sentence that was replaced, so a reader can
tell what changed.

These tests read text. They cannot show that a script behaves as described,
that coturn honours a line, or that a backlog count is right: they show that the
sentences the record names are gone and the true ones are in their place.
"""

import json
import pathlib
import re
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
TURN_SETUP = ROOT / 'docs' / 'deployment' / 'TURN_SETUP.md'
INSTALL = ROOT / 'docs' / 'deployment' / 'INSTALL.md'
PROJECT_STATUS = ROOT / 'docs' / 'PROJECT_STATUS.md'
PLAN = ROOT / 'docs' / 'plans' / '2026-12-08-authorization-adjudication.md'
REPORT = ROOT / 'docs' / 'audits' / '2026-12-authorization-adjudication.md'
BACKLOG_MD = ROOT / 'docs' / 'audits' / '2026-11-hardening-backlog.md'
BACKLOG_JSON = ROOT / 'docs' / 'audits' / '2026-11-hardening-backlog.json'
DEPLOY_SKILL = ROOT / '.agents' / 'skills' / 'wabi-deploy' / 'SKILL.md'
HANDOVER = ROOT / 'docs' / 'plans' / '2026-12-12-authorization-build-handover.md'
HANDOVER_NAME = 'docs/plans/2026-12-12-authorization-build-handover.md'


def flat_text(text: str) -> str:
    return ' '.join(text.split())


def flat(path) -> str:
    """The file's text with every run of whitespace collapsed to one space."""
    return flat_text(path.read_text())


def backlog_item(number: str) -> dict:
    data = json.loads(BACKLOG_JSON.read_text())
    for item in data['items']:
        if item['id'] == number:
            return item
    raise AssertionError(f'{number} is not in the backlog')


class TurnSetupTest(unittest.TestCase):
    def test_the_tailnet_range_and_what_a_listed_address_opens(self):
        text = flat(TURN_SETUP)
        # Tailscale and Headscale hand out addresses in both ranges; the relay
        # refuses the IPv6 one through fc00::/7.
        self.assertIn('fd7a:115c:a1e0::/48', text)
        self.assertIn('100.64-100.127', text)
        paragraph = flat_text(next(one for one in TURN_SETUP.read_text().split('\n\n')
                                   if 'Tailscale or Headscale' in flat_text(one)))
        self.assertIn('guests included', paragraph)
        # Nothing may claim that listing a range keeps it private.
        self.assertNotIn('which the relay now refuses; if your relay must carry calls', text)


class ProjectStatusTest(unittest.TestCase):
    def test_both_scripts_have_the_same_exception(self):
        text = flat(PROJECT_STATUS)
        self.assertNotIn('with one `launch.sh` exception', text)
        self.assertIn('one exception in each script is the same', text)
        self.assertIn('after the script\'s own off switch is switched back on', text)

class MergedPartTest(unittest.TestCase):
    """The branch up to f07d419 has been in main since 22 December 2026."""

    def test_the_status_page_names_the_merge(self):
        text = flat(PROJECT_STATUS)
        self.assertIn('`cbada74`', text)
        self.assertIn('`f07d419`', text)

class PlanTest(unittest.TestCase):
    def test_the_f3_row_names_the_exception_in_each_script(self):
        text = flat(PLAN)
        self.assertNotIn('`launch.sh` has one exception to "never changed"', text)
        self.assertIn('each script has one exception to "never changed"', text)
        self.assertIn('SETUP_WINDOWS_CALL_RELAY_SWITCH', text)


class InstallGuideTest(unittest.TestCase):
    def test_it_says_what_can_be_listed(self):
        text = flat(INSTALL)
        self.assertNotIn('refuses to relay to private and internal addresses unless you list them', text)
        self.assertIn('loopback', text)
        self.assertIn('100.64-127.x', text)


class DeploySkillTest(unittest.TestCase):
    def test_turn_hmac_key_is_not_needed_for_compose_to_parse(self):
        # The compose file is what makes that true.
        compose = (ROOT / 'docker-compose.yml').read_text()
        self.assertIn('TURN_HMAC_KEY=${TURN_HMAC_KEY:-}', compose)


if __name__ == '__main__':
    unittest.main()
