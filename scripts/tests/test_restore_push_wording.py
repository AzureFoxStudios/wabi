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


if __name__ == '__main__':
    unittest.main()
