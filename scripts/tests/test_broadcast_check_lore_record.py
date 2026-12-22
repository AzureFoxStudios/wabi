"""The audit record no longer says the lore:file-changed update reaches nobody.

broadcast-check.json said in three places that no code joins the `ch_<hex>`
room, so the update is dead. It is not: sockets join that room through the
access-checked join-channel (socketio/presence.rs), so the update reaches the
channel's members (guests who are members included) and a non-member admin who
opened an ungated channel.

This test reads the record only. It cannot prove the server's behaviour; the
code paths it names are covered by the server's own tests.
"""

import json
import pathlib
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
RECORD = ROOT / 'docs' / 'audits' / 'evidence' / '2026-12-authz' / 'results' / 'broadcast-check.json'
EMITS_KEY = 'wf_febbce85-6a6/bc-map:emits'
JUDGE_KEY = 'wf_febbce85-6a6/bc-judge:candidates'

STALE_STRINGS = [
    'No socket.join for a ch_ room exists',
    'that no code ever joins, so it reaches nobody',
    'room nobody joins, so it reaches no one',
]


def all_strings(value):
    if isinstance(value, str):
        yield value
    elif isinstance(value, dict):
        for item in value.values():
            yield from all_strings(item)
    elif isinstance(value, list):
        for item in value:
            yield from all_strings(item)


class LoreFileChangedRecordTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.record = json.loads(RECORD.read_text())

    def entry(self):
        entries = [e for e in self.record[EMITS_KEY]['items']
                   if e.get('name') == 'lore:file-changed']
        self.assertEqual(len(entries), 1)
        return entries[0]

    def test_the_room_is_entered_through_the_access_checked_join(self):
        scope = self.entry()['scope']
        self.assertIn('join-channel', scope)
        self.assertIn('presence.rs:765-814', scope)
        self.assertIn('channel members', scope)

    def test_the_concern_no_longer_calls_it_dead(self):
        concern = self.entry()['concern']
        self.assertNotIn('reaches no one', concern)
        self.assertIn('not a leak', concern.lower())

    def test_the_summary_carries_the_correction(self):
        summary = self.record[EMITS_KEY]['summary']
        self.assertIn('corrected 2026-12', summary.lower())
        self.assertIn('presence.rs:765-814', summary)

    def test_no_stale_sentence_survives_anywhere(self):
        for value in all_strings(self.record):
            for stale in STALE_STRINGS:
                self.assertNotIn(stale, value)


if __name__ == '__main__':
    unittest.main()
