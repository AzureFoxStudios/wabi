"""Nothing turns Google STUN on by default; where it is on, both scripts say so.
The Windows runs are in test_setup_windows_behaviour.py, launch.sh runs here."""

import unittest

from front_door_files import ROOT
from test_launch_proxy_switch import READY, Install

NOTICE = 'Google STUN is on in frontend/.env.'


def read(name):
    return (ROOT / name).read_text()


class GoogleStunTest(unittest.TestCase):
    def test_no_default_is_on(self):
        for name in ('frontend/Dockerfile', 'frontend/Dockerfile.bun'):
            self.assertIn('ARG VITE_ENABLE_GOOGLE_STUN=false', read(name))
        for name in ('scripts/launch.sh', 'scripts/setup-forWindows.ps1', '.env.example'):
            self.assertNotIn('GOOGLE_STUN=true', read(name), name)

    def test_the_docker_image_never_reads_it(self):
        self.assertNotIn('GOOGLE_STUN', read('core/crates/wabi-server/Dockerfile'))
        self.assertIn('**/.env*', read('.dockerignore').splitlines())
        self.assertIn("VITE_ENABLE_GOOGLE_STUN === 'true'", read('frontend/src/lib/turnConfig.ts'))

    def test_the_guide_says_what_happens_without_it(self):
        text = read('docs/deployment/TURN_SETUP.md')
        part = text[text.index('\n## With no STUN or TURN'):text.index('\n## Where the relay may send')]
        for word in ('VITE_TURN_SERVER', 'about 8 seconds', 'direct DM', 'direct file send', 'VITE_ENABLE_GOOGLE_STUN=true'):
            self.assertIn(word.lower(), part.lower())


class LaunchStunTest(Install):
    def frontend(self, root):
        return (root / 'frontend' / '.env').read_text()

    def test_new_set_ups_write_false_and_say_nothing(self):
        root = self.install(env_text=None, frontend=None)
        code, output, _ = self.run_script(root)
        self.assertEqual(code, 0, output)
        self.assertIn('VITE_ENABLE_GOOGLE_STUN=false\n', self.frontend(root))
        self.assertNotIn('Google', output)

    def test_an_install_that_has_it_on_keeps_it_and_is_told(self):
        for args in ((), ('--reconfigure',)):
            with self.subTest(args=args):
                root = self.install(READY, frontend='VITE_ENABLE_GOOGLE_STUN=true\n')
                code, output, _ = self.run_script(root, *args)
                self.assertEqual(code, 0, output)
                self.assertIn('VITE_ENABLE_GOOGLE_STUN=true\n', self.frontend(root))
                self.assertIn(NOTICE, output)
                self.assertIn('VITE_ENABLE_GOOGLE_STUN=false', output)


if __name__ == '__main__':
    unittest.main()
