"""The audit record no longer says the lore:file-changed update reaches nobody.

broadcast-check.json said in three places that no code joins the `ch_<hex>`
room, so the update is dead. It is not: sockets join that room through the
access-checked join-channel (socketio/presence.rs), so the update reaches the
channel's members (guests who are members included) and the owner or an admin
who opened the channel.

This test reads the records, and looks up in the source that the functions they
name are there. It cannot prove the server's behaviour; the server's own tests
do that.
"""

import json
import pathlib
import re
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
EVIDENCE = ROOT / 'docs' / 'audits' / 'evidence'
RECORD = EVIDENCE / '2026-12-authz' / 'results' / 'broadcast-check.json'
PRIMER = EVIDENCE / '2026-12-authz' / 'guard-model-primer.md'
SERVER = ROOT / 'core' / 'crates' / 'wabi-server' / 'src'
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
        self.assertIn('on_join_channel', scope)
        self.assertIn('require_access', scope)
        self.assertIn('channel members', scope)

    def test_the_concern_no_longer_calls_it_dead(self):
        concern = self.entry()['concern']
        self.assertNotIn('reaches no one', concern)
        self.assertIn('not a leak', concern.lower())

    def test_the_summary_carries_the_correction(self):
        summary = self.record[EMITS_KEY]['summary']
        self.assertIn('corrected 2026-12', summary.lower())
        self.assertIn('on_join_channel', summary)

    def test_no_stale_sentence_survives_anywhere(self):
        for value in all_strings(self.record):
            for stale in STALE_STRINGS:
                self.assertNotIn(stale, value)

    def lore_texts(self):
        entry = self.entry()
        texts = [entry[key] for key in ('where', 'scope', 'detail', 'concern')]
        texts.append(next(part for part in self.record[EMITS_KEY]['summary'].split('\n\n')
                          if part.startswith('lore:file-changed goes to')))
        notes = [value for value in all_strings(self.record[JUDGE_KEY])
                 if value.startswith('lore:file-changed goes to')]
        self.assertEqual(len(notes), 1)
        return texts + notes

    def test_line_numbers_do_not_come_back(self):
        # They were wrong a week later, and a test held them in place.
        for text in self.lore_texts():
            self.assertNotRegex(text, r'\.rs:\d|(?<=[ (,]):\d{2,}')

    def test_admins_are_not_said_to_reach_ungated_channels_only(self):
        for text in self.lore_texts():
            self.assertNotRegex(text, r'ungated channels?')

    def test_the_named_functions_exist(self):
        named = {
            'api/lore.rs': ('emit_lore_file_changed', 'snapshot', 'upload_file', 'upload_recording',
                            'delete_file', 'ensure_channel_member'),
            'socketio/presence.rs': ('on_join_channel',),
            'channel_access.rs': ('require_access',),
            'socketio/shared.rs': ('evict_channel_user_rooms', 'evict_channel_disallowed'),
        }
        texts = ' '.join(self.lore_texts())
        for file, functions in named.items():
            source = (SERVER / file).read_text()
            self.assertIn(file, texts)
            for function in functions:
                with self.subTest(file=file, function=function):
                    self.assertIn(function, texts)
                    self.assertRegex(source, rf'\bfn {re.escape(function)}\b')

    def test_the_primer_carries_the_correction(self):
        line = next(one for one in PRIMER.read_text().splitlines() if 'ch_{:x}' in one)
        self.assertNotIn('no socket code joins', line)
        self.assertIn('join-channel', line)
        self.assertIn('Corrected 2026-12', line)

    def test_the_readme_names_the_two_files_left_as_reported(self):
        paragraph = next(one for one in (EVIDENCE / 'README.md').read_text().split('\n\n')
                         if 'lore:file-changed' in one)
        for named in ('rows.json', 'findings.json', 'broadcast-check.json'):
            self.assertIn(named, paragraph)


if __name__ == '__main__':
    unittest.main()
