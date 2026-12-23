"""What a restore says about notifications matches what happens.

A restore signs everyone out, so no device gets notifications until its person signs in
again on it. Background push then usually registers itself again; turning Notifications
off and on is only for when it does not. Reads text only.
"""

import json
import pathlib
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
LOCALES = {name: json.loads((ROOT / f'frontend/src/lib/i18n/locales/{name}.json').read_text(encoding='utf-8'))
           for name in ('en', 'es', 'th')}
GUIDES = {name: ' '.join((ROOT / f'docs/deployment/{name}').read_text(encoding='utf-8').split())
          for name in ('SELF-HOST-GUIDE.md', 'DESKTOP_HOSTING.md', 'BACKUP_AND_RECOVERY.md')}
OLD = ('Notifications stop on every device', 'Notifications are off on every device', 'turns them on again',
       'se detienen en todos los dispositivos', 'quedan desactivadas en todos los dispositivos',
       'การแจ้งเตือนจะหยุดในทุกอุปกรณ์', 'การแจ้งเตือนจะปิดอยู่ในทุกอุปกรณ์', 'เจ้าของจะเข้าสู่ระบบ')


class RestorePushWordingTest(unittest.TestCase):
    def test_the_desktop_app_says_when_notifications_come_back(self):
        for name, texts in LOCALES.items():
            path = f"{texts['settings']['title']} › {texts['settings']['tabs']['notifications']}"
            for key in ('confirm_restore', 'msg_snapshot_restored'):
                text = texts['host_page'][key]
                for phrase in OLD:
                    self.assertNotIn(phrase, text, f'{name} {key}')
                self.assertIn(path, text, f'{name} {key}')

    def test_the_guides_say_the_same(self):
        for name, text in GUIDES.items():
            for phrase in ('turns them on again', 'turns notifications on again'):
                self.assertNotIn(phrase, text, name)
            self.assertIn('Settings › Notifications', text, name)
            self.assertIn('usually', text[max(0, text.index('Settings › Notifications') - 900):][:900], name)

    def test_the_backup_guide_says_it_where_the_sign_out_is_described(self):
        self.assertIn('run `wabi-sync login` again. Push devices registered before the restore are cut off by that '
                      'sign-out', GUIDES['BACKUP_AND_RECOVERY.md'])


if __name__ == '__main__':
    unittest.main()
