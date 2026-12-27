"""Tests check passwords all the time, and that is slow on purpose: the packages that do it are
optimised in development builds too (Cargo.toml). Cargo only warns when that list names a package
the workspace no longer has, and the tests would quietly take minutes longer again."""

import pathlib
import re
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]


class FastPasswordHashingTest(unittest.TestCase):
    def test_the_packages_that_hash_passwords_are_optimised_in_development_builds(self):
        manifest = (ROOT / 'Cargo.toml').read_text(encoding='utf-8')
        section = manifest.split('\n[profile.dev.package]\n')[1].split('\n[')[0]
        optimised = re.findall(r'^([a-z0-9-]+)\.opt-level = 3$', section, re.M)
        locked = re.findall(r'^name = "([^"]+)"$', (ROOT / 'Cargo.lock').read_text(encoding='utf-8'), re.M)
        self.assertLessEqual({'bcrypt', 'blowfish', 'argon2', 'blake2'}, set(optimised))
        self.assertEqual([name for name in optimised if name not in locked], [])


if __name__ == '__main__':
    unittest.main()
