"""The relay documents say only what the scripts and the relay really do.

f3c-launch-relay-rules-in-one-file and its neighbours changed what the setup
scripts do with the call relay, and the relay's own configuration refuses more
addresses than it used to. Several documents still described the older
behaviour. Each correction here quotes the sentence it replaced, so a reader can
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


def flat(path) -> str:
    """The file's text with every run of whitespace collapsed to one space."""
    return ' '.join(path.read_text().split())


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
        paragraph = text[text.index('Tailscale or Headscale'):]
        self.assertIn('guests included', paragraph)
        # Nothing may claim that listing a range keeps it private.
        self.assertNotIn('which the relay now refuses; if your relay must carry calls', text)


class ProjectStatusTest(unittest.TestCase):
    def test_both_scripts_have_the_same_exception(self):
        text = flat(PROJECT_STATUS)
        self.assertNotIn('with one `launch.sh` exception', text)
        self.assertIn('one exception in each script is the same', text)
        self.assertIn('after the script\'s own off switch is switched back on', text)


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


class AuditReportTest(unittest.TestCase):
    def test_the_relay_fix_says_it_was_not_tried_against_a_real_relay(self):
        text = flat(REPORT)
        self.assertNotIn('only in build round 8c4)', text)
        self.assertIn("only in build round 8c4, in the relay's configuration and not tried against a real coturn", text)


class HardeningBacklogTest(unittest.TestCase):
    def test_b22_no_longer_counts_the_two_fixed_holes(self):
        for text in (flat(BACKLOG_MD), backlog_item('B-22')['evidence']):
            self.assertNotIn('14 confirmed holes', text)
            self.assertNotIn('among them the bundled TURN relay reaching private addresses', text)
            self.assertIn('execution-proxy#5', text)   # named as fixed, not as open
            self.assertIn('no longer count', text)

    def test_b20_lists_the_questions_that_still_wait(self):
        for text in (flat(BACKLOG_MD), backlog_item('B-20')['evidence']):
            self.assertNotIn('Still waiting: three small follow-up questions', text)
            for asked in ('H1', 'A1 to A6', 'R1 to R6', 'T1 to T3', 'N1 to N4', 'V1', 'V2'):
                self.assertIn(asked, text, asked)
        # The record's older sentences about rounds 8c1 and 8c2 are gone too.
        waiting = flat(BACKLOG_MD)
        self.assertNotIn('three new ones from build round 8c1', waiting)
        self.assertNotIn('nothing is built', backlog_item('B-20')['evidence'])


class DeploySkillTest(unittest.TestCase):
    def test_turn_hmac_key_is_not_needed_for_compose_to_parse(self):
        text = flat(DEPLOY_SKILL)
        self.assertNotIn('required even when turn profile is off', text)
        self.assertIn('is not needed for compose to parse', text)
        self.assertIn('WABI_TURN_ENABLED=true', text)
        # The compose file is what makes that true.
        compose = (ROOT / 'docker-compose.yml').read_text()
        self.assertIn('TURN_HMAC_KEY=${TURN_HMAC_KEY:-}', compose)


if __name__ == '__main__':
    unittest.main()
