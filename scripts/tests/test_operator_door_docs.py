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
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
SECURITY = ROOT / 'docs' / 'SECURITY-MODEL.md'
ENV_EXAMPLE = ROOT / '.env.example'


def read(path):
    return path.read_text(encoding='utf-8')


def section_7(text):
    _, _, rest = text.partition('## 7. Break-glass operator')
    section, _, _ = rest.partition('\n## 8.')
    assert section, 'SECURITY-MODEL.md has no section 7'
    return section


def flat(text):
    return ' '.join(text.split())


class SecurityModel(unittest.TestCase):
    def setUp(self):
        self.text = read(SECURITY)
        self.section = section_7(self.text)

    def test_keeps_the_machine_access_sentence(self):
        self.assertIn(
            'Anyone who can run programs on the server machine and read its environment can use these commands.',
            flat(self.section),
        )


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


if __name__ == '__main__':
    unittest.main()
