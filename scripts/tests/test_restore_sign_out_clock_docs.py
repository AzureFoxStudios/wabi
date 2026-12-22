"""The guides say how the sign-out after a restore treats clocks.

It proves the words are there, not that they are true on a real machine;
tests/restore_sign_out_contract.rs runs the server and the restore tool.
"""

import pathlib
import unittest

DOCS = pathlib.Path(__file__).resolve().parents[2] / 'docs'


def paragraphs(name: str) -> list[str]:
    return [' '.join(part.split()) for part in (DOCS / name).read_text().split('\n\n')]


class RestoreSignOutClockDocsTest(unittest.TestCase):
    def one(self, name: str, start: str) -> str:
        found = [part for part in paragraphs(name) if start in part]
        self.assertEqual(len(found), 1, f'{name}: {start}')
        return found[0]

    def test_the_restore_guide(self):
        name = 'deployment/BACKUP_AND_RECOVERY.md'
        plain = self.one(name, 'A plain restore signs everyone out.')
        self.assertIn('`data/signed-out-on-restore`, that holds the time of the restore', plain)
        self.assertIn('0644', plain)
        self.assertNotIn('`data/signed-out-on-restore` (mode 0600)', plain)
        clock = self.one(name, 'Check the clock before the first start.')
        for words in ('the newest change in the restored data', 'before the first start', 'WABI_JWT_KEY if it is set',
                      '32', 'The server starts all the same'):
            self.assertIn(words, clock)
        step = self.one(name, '7. Run `wabi-instance-snapshot rotate-signing-key')
        self.assertIn("Check the server's clock before that first start", step)
        self.assertNotIn('private marker', step)

    def test_the_other_documents(self):
        row = next(line for line in (DOCS / 'architecture/INSTANCE_RECOVERY_INVENTORY.md').read_text().splitlines()
                   if 'signed-out-on-restore' in line)
        self.assertIn('do not delete', row)
        desktop = self.one('deployment/DESKTOP_HOSTING.md', 'signed-out-on-restore')
        self.assertIn('always signs with this `jwt_secret`', desktop)
        self.assertNotIn('private `signed-out-on-restore`', desktop)
        self.assertIn('clock', self.one('SECURITY-MODEL.md', '**Rotating `jwt_secret`:**'))
        status = next(line for line in (DOCS / 'PROJECT_STATUS.md').read_text().splitlines()
                      if line.startswith('- **Build round 8c3'))
        self.assertIn("the server's clock", status)
        self.assertNotIn('round r1', status)


if __name__ == '__main__':
    unittest.main()
