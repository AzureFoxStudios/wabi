import pathlib
import re
import unittest

CI = (pathlib.Path(__file__).resolve().parents[2] / '.github' / 'workflows' / 'ci.yml').read_text()


def job(name):
    return re.search(rf'\n  {name}:\n(.*?)(?=\n  (?:#|[\w-]+:\n)|\Z)', CI, re.S).group(1)


class TestFilesInMemoryTest(unittest.TestCase):
    def test_the_rust_tests_keep_their_files_in_memory(self):
        self.assertIn('      TMPDIR: /dev/shm\n', job('test').partition('    steps:\n')[0])

    def test_the_power_loss_tests_use_a_real_disk(self):
        self.assertNotIn('TMPDIR', job('power-loss'))


if __name__ == '__main__':
    unittest.main()
