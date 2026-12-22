"""The docs describe the operator door as built (task
r2-docs-operator-door-secret-and-no-throttle, owner's answer 44 and the
warn default for question T2).

The door has no rate limit; a random secret of at least 24 characters is
what protects it; the server checks only length and known example values and
warns; the door's commands get a fixed 30 seconds. The documented commands
stay as they were.

This proves the words are in the files, not that they are clear to a
beginner or that the commands work on a real machine.
"""
import pathlib
import re
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
SECURITY = ROOT / 'docs' / 'SECURITY-MODEL.md'
CHECKPOINT = ROOT / 'docs' / 'deployment' / 'OPERATOR_CHECKPOINT_CONTROL.md'
INSTALL = ROOT / 'docs' / 'deployment' / 'INSTALL.md'
ENV_EXAMPLE = ROOT / '.env.example'
PEER = ROOT / 'docs' / 'deployment' / 'CHECKPOINT_PEER_CANDIDATES.md'
OPERATOR_RS = ROOT / 'core' / 'crates' / 'wabi-server' / 'src' / 'api' / 'operator.rs'

MAKE = 'openssl rand -hex 32'

# The block "Commands, before and after this change" in SECURITY-MODEL.md,
# command lines only. They must stay word for word.
COMMAND_LINES = [
    "curl -H 'x-operator-secret: <secret>' http://127.0.0.1:3001/api/operator/status",
    "curl -H 'x-operator-secret: <secret>' http://127.0.0.1:3091/api/operator/status",
    "curl -X POST -H 'x-operator-secret: <secret>' -H 'content-type: application/json' \\",
    "  -d '{\"userId\":<id>}' http://127.0.0.1:3091/api/operator/reset-owner",
    "docker exec wabi-server sh -c 'wget -qO- --header \"x-operator-secret: $WABI_OPERATOR_SECRET\" http://127.0.0.1:3091/api/operator/status'",
]


def read(path):
    return path.read_text(encoding='utf-8')


def section_7(text):
    _, _, rest = text.partition('## 7. Break-glass operator')
    section, _, _ = rest.partition('\n## 8.')
    assert section, 'SECURITY-MODEL.md has no section 7'
    return section


def paragraphs(text):
    return [p for p in re.split(r'\n\s*\n', text) if p.strip()]


def flat(text):
    return ' '.join(text.split())


class SecurityModel(unittest.TestCase):
    def setUp(self):
        self.text = read(SECURITY)
        self.section = section_7(self.text)

    def test_no_rate_limit_claim_remains(self):
        self.assertNotIn('per-peer rate', self.text)
        self.assertNotIn('429 until it refills', self.text)

    def test_says_the_door_has_no_rate_limit_and_why(self):
        body = flat(self.section)
        self.assertIn('no rate limit', body)
        self.assertIn('127.0.0.1', body)

    def test_one_paragraph_names_24_random_and_how_to_make_one(self):
        found = [
            p for p in paragraphs(self.section)
            if '24' in p and 'random' in p and MAKE in flat(p)
        ]
        self.assertTrue(found, 'no paragraph in section 7 has 24, random and the openssl command')

    def test_says_length_is_checked_and_randomness_is_not(self):
        sentences = re.split(r'(?<=[.;:])\s+', flat(self.section))
        self.assertTrue(
            any('length' in s and 'not randomness' in s for s in sentences),
            'no sentence says the server checks length and not randomness',
        )

    def test_says_it_warns_and_still_starts(self):
        body = flat(self.section)
        self.assertIn('warns', body)
        self.assertIn('still starts', body)

    def test_says_the_door_timeout_is_a_fixed_30_seconds(self):
        body = flat(self.section)
        self.assertIn('fixed 30 seconds', body)
        self.assertIn('WABI_HTTP_TIMEOUT_SECS', body)

    def test_keeps_the_machine_access_sentence(self):
        self.assertIn(
            'Anyone who can run programs on the server machine and read its environment can use these commands.',
            flat(self.section),
        )

    def test_runbook_step_and_table_row_give_the_minimum(self):
        _, _, runbook = self.text.partition('**Lost password AND no recovery codes, but have machine console:**')
        step_1 = flat(runbook.split('\n2. ')[0])
        self.assertIn('24', step_1)
        self.assertIn('random', step_1)
        row = [line for line in self.text.splitlines() if line.startswith('| `WABI_OPERATOR_SECRET` |')]
        self.assertEqual(len(row), 1)
        self.assertIn('24', row[0])
        self.assertIn('random', row[0])

    def test_the_documented_commands_are_unchanged(self):
        lines = self.section.splitlines()
        for command in COMMAND_LINES:
            self.assertIn(command, lines)


class CheckpointControl(unittest.TestCase):
    def test_shows_how_to_make_the_secret_and_the_docker_step(self):
        text = read(CHECKPOINT)
        self.assertIn(MAKE, text)
        self.assertIn('random', text)
        self.assertIn('docker compose up -d', text)
        self.assertIn('24', flat(text))

    def test_says_the_door_has_no_rate_limit(self):
        self.assertIn('no rate limit', flat(read(CHECKPOINT)))


class Install(unittest.TestCase):
    def test_timeout_row_names_the_operator_door(self):
        rows = [line for line in read(INSTALL).splitlines() if line.startswith('| `WABI_HTTP_TIMEOUT_SECS` |')]
        self.assertEqual(len(rows), 1)
        self.assertIn('operator door', rows[0])
        self.assertIn('30', rows[0])


class EnvExample(unittest.TestCase):
    def test_mentions_the_secret_only_in_comments(self):
        lines = read(ENV_EXAMPLE).splitlines()
        named = [line for line in lines if 'WABI_OPERATOR_SECRET' in line]
        self.assertTrue(any(line.lstrip().startswith('#') for line in named))
        for line in named:
            self.assertTrue(
                line.lstrip().startswith('#'),
                'a non-comment line in .env.example sets WABI_OPERATOR_SECRET',
            )
        self.assertIn(MAKE, read(ENV_EXAMPLE))


class PeerCandidates(unittest.TestCase):
    def test_claims_no_limit_on_the_door(self):
        text = flat(read(PEER)).lower()
        for claim in ('rate limit', 'rate-limit', 'throttl', '429'):
            self.assertNotIn(claim, text)


class OperatorModuleComment(unittest.TestCase):
    def test_module_comment_names_the_strength_rule_and_warning(self):
        header = '\n'.join(
            line for line in read(OPERATOR_RS).splitlines() if line.startswith('//!')
        )
        self.assertIn('24', header)
        self.assertIn('random', header)
        self.assertIn('warn', header)


if __name__ == '__main__':
    unittest.main()
