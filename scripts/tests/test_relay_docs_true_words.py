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

    def test_what_a_later_round_repaired_is_not_told_as_if_it_still_happened(self):
        text = flat(PROJECT_STATUS)
        self.assertNotIn('which it deletes, and writes every other line', text)
        self.assertNotIn('each now quotes what it replaced', text)


class GithubChecksTest(unittest.TestCase):
    def test_no_document_says_the_checks_never_ran(self):
        for path in (PROJECT_STATUS, HANDOVER, PLAN, REPORT, BACKLOG_MD, BACKLOG_JSON):
            for old in ('CI has never run on', '(CI) have never run on', 'Never run on the branch'):
                with self.subTest(document=path.name, old=old):
                    self.assertNotIn(old, flat(path))


class MergedPartTest(unittest.TestCase):
    """The branch up to f07d419 has been in main since 22 December 2026."""

    def test_the_status_page_names_the_merge(self):
        text = flat(PROJECT_STATUS)
        self.assertIn('`cbada74`', text)
        self.assertIn('`f07d419`', text)

    def test_no_guide_calls_the_whole_branch_unmerged(self):
        guides = [ROOT / 'docs' / name for name in ('NETWORKING.md', 'SECURITY-MODEL.md', 'PROJECT_STATUS.md')]
        for folder in ('addons', 'architecture', 'deployment', 'features'):
            guides += sorted((ROOT / 'docs' / folder).glob('*.md'))
        old = re.compile(r'claude/bold-pasteur-gfch5s`[^.;]{0,60}\b(not|unmerged)[^.;]{0,12}(merged|deployed|released)')
        for path in guides:
            with self.subTest(document=path.name):
                self.assertIsNone(old.search(flat(path)))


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

    def test_b20_points_to_the_one_list_of_open_questions(self):
        row = next(line for line in BACKLOG_MD.read_text().split('\n') if line.startswith('| B-20 |'))
        for text in (flat_text(row), backlog_item('B-20')['evidence']):
            self.assertIn(HANDOVER_NAME, text)
            self.assertIn('section 3', text)
            # A second copy of the list goes stale with the next reply.
            for copied in ('T1 to T3', 'N1 to N4', 'V1 and V2', 'Still waiting: three small follow-up questions'):
                self.assertNotIn(copied, text)
        self.assertNotIn('three new ones from build round 8c1', flat_text(row))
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
