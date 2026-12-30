import pathlib
import re
import unittest

APP = pathlib.Path(__file__).resolve().parents[2] / 'src-tauri/gen/android/app/src/main/java/chat/wabi/app'


class AndroidWindowTest(unittest.TestCase):
    """Two things in MainActivity.kt that a build doesn't miss when they are gone. In December 2026
    the first one was lost while the file was written anew, and every check stayed green."""

    def setUp(self):
        self.window = (APP / 'MainActivity.kt').read_text()
        self.share = (APP / 'PhoneSharePlugin.kt').read_text()

    def body(self, text, function):
        match = re.search(rf'^  override fun {function}\(.*?\n  }}$', text, re.M | re.S)
        self.assertIsNotNone(match, f'{function} is missing')
        return match.group(0)

    def test_a_link_never_opens_in_place_of_wabi(self):
        self.assertIn('setSupportMultipleWindows(true)', self.body(self.window, 'onWebViewCreate'))

    def test_a_share_that_comes_before_the_plugins_is_kept_and_taken_once(self):
        self.assertIn('setIntent(intent)', self.body(self.window, 'onNewIntent'))
        self.assertIn('receive(activity.intent)', self.body(self.share, 'onResume'))
        self.assertNotIn('fun onNewIntent', self.share)


if __name__ == '__main__':
    unittest.main()
