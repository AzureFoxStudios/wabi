"""The call relay rules of scripts/setup-forWindows.ps1, run under PowerShell 7.

Helpers come from test_setup_windows_behaviour.py, which also says how pwsh is
found and what such tests cannot prove (Windows PowerShell 5.1, Docker Compose,
a real server or coturn). Fake values only.
"""

from __future__ import annotations

import json
import pathlib
import re
import tempfile
import unittest

import test_setup_windows_behaviour as base

ROOT = base.ROOT
URIS = json.loads((ROOT / 'scripts' / 'tests' / 'fixtures' / 'turn_uris.json').read_text(encoding='utf-8'))
PRIVATE = '192.168.1.10'


class RelayRules(unittest.TestCase):
    """What the classes below share. It has no tests of its own."""
    PUBLIC = base.WindowsEnvReadingTest.PUBLIC
    URI = base.WindowsEnvReadingTest.URI
    KEYS = base.WindowsEnvReadingTest.KEYS
    OWN_RELAY = base.WindowsEnvReadingTest.OWN_RELAY
    OUTSIDE = 'turn:turn.example.com:3478'
    OUTSIDE_SECRET = 'WABI_TURN_SECRET=test-only-outside-relay-secret\n'
    run_all = base.WindowsEnvReadingTest.run_all
    ok = base.WindowsEnvReadingTest.ok
    assert_stopped = base.WindowsEnvReadingTest.assert_stopped
    assert_kept = base.WindowsEnvReadingTest.assert_kept
    assert_not_shown = base.WindowsEnvReadingTest.assert_not_shown

    def setUp(self):
        if base.PWSH_ERROR:
            self.fail(base.PWSH_ERROR)

    @property
    def taken_over(self) -> str:
        """This script's own switch, with the operator's address beside it."""
        return self.OWN_RELAY.replace(f'WABI_TURN_URI={self.URI}', f'WABI_TURN_URI={self.OUTSIDE}')


@unittest.skipUnless(base.HAVE_PWSH, 'pwsh not installed')
class WindowsTurnUriRuleTest(RelayRules):
    """A kept WABI_TURN_URI is checked by the server's own rule (TurnEndpoint::parse)."""

    def test_the_shared_list_is_judged_as_the_server_judges_it(self):
        def bare(uri: str) -> str:
            return uri[1:-1] if uri[:1] == '"' and uri[-1:] == '"' else uri
        uris = [bare(uri) for uri in URIS['accepted'] + URIS['refused']]
        for culture in ('', 'th-TH', 'tr-TR'):
            with tempfile.TemporaryDirectory(prefix='wabi-win-uris-') as tmp:
                answers = base.run_functions(pathlib.Path(tmp), [('Test-WabiTurnUri', {'Uri': uri}) for uri in uris],
                                             culture=culture)
            for number, (uri, answer) in enumerate(zip(uris, answers)):
                with self.subTest(uri=uri, culture=culture):
                    self.assertFalse(answer['stopped'], answer['error'])
                    if number < len(URIS['accepted']):
                        self.assertFalse(answer['result'], 'the server accepts it')
                    else:
                        self.assertTrue(answer['result'], 'the server refuses it')
                        self.assertNotIn('\n', answer['result'])
                        self.assertNotIn('example', answer['result'])

    def test_an_address_is_shown_as_the_server_writes_it(self):
        cases = {'turn:turn.example.com': self.OUTSIDE, 'TURNS://Turn.Example.com.': 'turns:turn.example.com:5349',
                 'turn:[2001:0DB8:0:0::1]:03478': 'turn:[2001:db8::1]:3478', 'TURN:203.0.113.7': 'turn:203.0.113.7:3478',
                 # A bare name is fine for the server, but may be a key in the wrong line.
                 'q7-bare-name': 'the address in WABI_TURN_URI'}
        outs = self.run_all({uri: {'env': f'{self.KEYS}WABI_TURN_ENABLED=true\nWABI_TURN_URI={uri}\n'} for uri in cases})
        for uri, shown in cases.items():
            with self.subTest(uri=uri):
                self.assert_kept(self.ok(outs[uri]))
                self.assertIn(f'Call relay: on at {shown}.', outs[uri]['text'])

    BAD = ('turn:turn.example.com:99999', 'https://turn.example.com/x', 'turn:user:q7-password@turn.example.com:3478',
           'turn:turn.example.com?transport=udp', 'turn:[::]:3478')

    def test_a_relay_switched_on_by_hand_with_a_refused_address_stops_before_writing(self):
        # The server would not start with it, whatever the answers of this run are.
        cases = {f'{uri}, {name}': {'env': f'{self.KEYS}WABI_TURN_ENABLED=true\nWABI_TURN_URI={uri}\n', **case}
                 for uri in self.BAD for name, case in {
                     'relay chosen': {}, 'relay not chosen': {'enable_turn': False}, 'no answer': {'public_ip': ''}}.items()}
        for name, out in self.run_all(cases).items():
            with self.subTest(case=name):
                self.assert_stopped(out, 'WABI_TURN_URI in .env is not one the server accepts')
                self.assertIn('set WABI_TURN_ENABLED=false', out['error'])
                self.assert_not_shown(out, '99999', 'https:', 'q7', 'turn.example.com')

    def test_an_address_the_server_does_not_read_never_stops_the_script(self):
        outs = self.run_all({f'{uri}, {turn}': {
            'env': f'{self.KEYS}WABI_TURN_ENABLED=false\nWABI_TURN_URI={uri}\n', 'enable_turn': turn}
            for uri in self.BAD for turn in (True, False)})
        for name, out in outs.items():
            with self.subTest(case=name):
                self.assert_kept(self.ok(out))
                self.assertEqual(out['result']['RelayReason'], 'hand-off')
                self.assert_not_shown(out, 'q7')

    def test_a_refused_address_with_a_matching_mark_is_checked_too(self):
        bad = 'turn:user:q7-password@turn.example.com'
        marks = f'SETUP_WINDOWS_CALL_RELAY_SWITCH=true\nWABI_TURN_URI={bad}\nSETUP_WINDOWS_CALL_RELAY_URI={bad}\n'
        outs = self.run_all({
            'by hand': {'env': f'{self.KEYS}WABI_TURN_ENABLED=TRUE\n{marks}'},
            'no answer': {'env': f'{self.KEYS}WABI_TURN_ENABLED=true\n{marks}', 'public_ip': ''},
            'own switch': {'env': f'{self.KEYS}WABI_TURN_ENABLED=true\n{marks}'}})
        for name, out in outs.items():
            with self.subTest(case=name):
                self.assert_not_shown(out, 'q7')
                if name == 'own switch':
                    self.assertEqual(base.env_lines(self.ok(out)['env'])['WABI_TURN_URI'], [self.URI])
                else:
                    self.assert_stopped(out, 'WABI_TURN_URI in .env is not one the server accepts')

    def test_nobody_is_told_to_switch_a_refused_address_on(self):
        marks = 'SETUP_WINDOWS_CALL_RELAY_SWITCH=true\nWABI_TURN_ENABLED=true\n'
        outs = self.run_all({uri: {'env': f'{self.KEYS}{marks}WABI_TURN_URI={uri}\n', 'enable_turn': False}
                             for uri in (*self.BAD, self.OUTSIDE)})
        for uri, out in outs.items():
            with self.subTest(uri=uri):
                self.assertFalse(self.ok(out)['result']['RelayOn'])
                self.assertEqual('To keep using it, set WABI_TURN_ENABLED=true' in out['text'], uri == self.OUTSIDE)

    def test_an_address_this_script_cannot_read_never_stops_it(self):
        out = self.ok(self.run_all({'one': {
            'env': f'{self.KEYS}WABI_TURN_ENABLED=true\nWABI_TURN_URI=${{RELAY}}/x\n'}})['one'])
        self.assert_kept(out)
        self.assertTrue(out['result']['RelayOn'])

    def test_this_scripts_own_switch_goes_off_beside_a_refused_address(self):
        marks = 'SETUP_WINDOWS_CALL_RELAY_SWITCH=true\nWABI_TURN_ENABLED=true\n'
        cases = {f'{uri}, {name}': {'env': f'{self.KEYS}{marks}WABI_TURN_URI={uri}\n', **case}
                 for uri in self.BAD for name, case in {
                     'an address': {}, 'no answer': {'public_ip': ''}, 'twice': {'runs': 2}}.items()}
        for name, out in self.run_all(cases).items():
            with self.subTest(case=name):
                self.ok(out)
                new = base.env_lines(out['env'])
                self.assertEqual(new['WABI_TURN_ENABLED'], ['false'])
                self.assertEqual(new['WABI_TURN_URI'], [name.rpartition(', ')[0]])
                self.assertEqual(out['result']['RelayReason'], 'uri-refused')
                self.assertIn('Call relay: off. WABI_TURN_URI in .env (set by you) is not one the server accepts',
                              out['text'])
                self.assertIn('then set WABI_TURN_ENABLED=true in .env yourself', out['text'])
                self.assert_not_shown(out, '99999', 'turn.example.com', 'q7')


@unittest.skipUnless(base.HAVE_PWSH, 'pwsh not installed')
class WindowsSwitchOwnerTest(RelayRules):
    """WABI_TURN_ENABLED is this script's own only by its exact text."""

    def test_any_change_to_the_switch_makes_it_the_operators(self):
        off = f'{self.KEYS}SETUP_WINDOWS_CALL_RELAY_SWITCH=false\n'
        on = self.KEYS + self.OWN_RELAY
        forms = ('WABI_TURN_ENABLED={}  # mine', 'WABI_TURN_ENABLED="{}"', 'WABI_TURN_ENABLED = {}',
                 'export WABI_TURN_ENABLED={}', ' WABI_TURN_ENABLED={}', 'WABI_TURN_ENABLED={} ')
        cases = {form.format('false'): {'env': f'{off}{form.format("false")}\n'} for form in forms}
        cases['WABI_TURN_ENABLED=FALSE'] = {'env': f'{off}WABI_TURN_ENABLED=FALSE\n'}
        for form in forms:
            cases[form.format('true')] = {'env': on.replace('WABI_TURN_ENABLED=true', form.format('true')),
                                          'enable_turn': False}
        for name, out in self.run_all(cases).items():
            with self.subTest(line=name):
                self.assert_kept(self.ok(out))
                self.assertEqual(out['result']['RelayOn'], 'true' in name)
                self.assertEqual(out['result']['RelayReason'], 'hand-on' if 'true' in name else 'hand-off')

    def test_this_scripts_own_off_is_switched_on_again_and_said(self):
        with tempfile.TemporaryDirectory(prefix='wabi-win-switch-') as tmp:
            tmp_path = pathlib.Path(tmp)
            root = base.make_root(tmp_path, None)
            words = ('Call relay: switched on (an earlier run of this script had turned it off). To keep it off, run '
                     'with -DisableTurn, or delete the SETUP_WINDOWS_CALL_RELAY_SWITCH line from .env')
            texts = []
            for turn in (False, True, True):
                out = base.run_in_root(tmp_path, root, self.PUBLIC, turn)
                self.assertEqual(out['code'], 0, out['stderr'][-2000:])
                self.assertEqual(base.env_lines(out['env'])['WABI_TURN_ENABLED'], ['true' if turn else 'false'])
                texts.append('\n'.join(step['Text'] for step in out['json']['NextSteps']))
            self.assertEqual([words in text for text in texts], [False, True, False])
            # What the notice says to do works.
            env = (root / '.env').read_text().replace('WABI_TURN_ENABLED=true', 'WABI_TURN_ENABLED=false')
            (root / '.env').write_text(re.sub(r'SETUP_WINDOWS_CALL_RELAY_SWITCH=.*\n', '', env))
            out = base.run_in_root(tmp_path, root, self.PUBLIC, True)
            self.assertEqual(base.env_lines(out['env'])['WABI_TURN_ENABLED'], ['false'])
            self.assertEqual(out['json']['Result']['RelayReason'], 'hand-off')

    def test_nobody_is_told_to_delete_the_secret_of_a_relay_elsewhere(self):
        env = self.KEYS + self.OUTSIDE_SECRET + self.taken_over
        outs = self.run_all({
            'on': {'env': env}, 'not chosen': {'env': env, 'enable_turn': False},
            'off by this script': {'env': env.replace('=true', '=false')},
            'by hand': {'env': f'{self.KEYS}{self.OUTSIDE_SECRET}WABI_TURN_ENABLED=true\nWABI_TURN_URI={self.OUTSIDE}\n'},
        })
        for name, out in outs.items():
            with self.subTest(case=name):
                self.ok(out)
                self.assertIn(self.OUTSIDE_SECRET.encode(), out['env'])
                self.assertIn(f'WABI_TURN_URI={self.OUTSIDE}\n'.encode(), out['env'])
                self.assertEqual(out['result']['RelayOn'], name in ('on', 'by hand'))
                self.assertNotEqual(out['result']['RelayReason'], 'secret-differs')
                self.assertNotRegex(out['text'], '(?i)delete WABI_TURN_SECRET')
                self.assert_not_shown(out, 'test-only-outside')
                if name == 'not chosen':
                    self.assertIn('looks like a relay you set yourself', out['text'])
                    self.assertIn('set WABI_TURN_ENABLED=true in .env', out['text'])
                else:
                    self.assertIn('WABI_TURN_SECRET in .env differs from TURN_HMAC_KEY. If WABI_TURN_URI is this '
                                  "machine's bundled relay, calls through it will fail; if it is another relay, this is "
                                  'expected.', out['text'])

    def test_a_relay_elsewhere_does_not_depend_on_this_pcs_address(self):
        env = self.KEYS + self.OUTSIDE_SECRET + self.taken_over
        for address, out in self.run_all({ip: {'env': env, 'public_ip': ip} for ip in (PRIVATE, '127.0.0.1')}).items():
            with self.subTest(address=address):
                self.ok(out)
                self.assertTrue(out['result']['RelayOn'])
                self.assertEqual(base.env_lines(out['env'])['WABI_TURN_ENABLED'], ['true'])

    def test_a_secret_beside_this_scripts_own_address_is_judged_as_before(self):
        out = self.ok(self.run_all({'one': {'env': self.KEYS + self.OUTSIDE_SECRET + self.OWN_RELAY}})['one'])
        self.assertEqual(out['result']['RelayReason'], 'secret-differs')
        self.assertIn('Delete WABI_TURN_SECRET and run this script again.', out['text'])

    def test_an_old_address_beside_a_switch_of_yours_is_pointed_out(self):
        env = self.KEYS + self.OWN_RELAY.replace('WABI_TURN_ENABLED=true', 'WABI_TURN_ENABLED=true # keep on')
        outs = self.run_all({'new': {'env': env, 'public_ip': '198.51.100.4'}, 'same': {'env': env},
                             'no answer': {'env': env, 'public_ip': ''}})
        for name, out in outs.items():
            with self.subTest(case=name):
                self.assert_kept(self.ok(out))
                self.assertEqual('still has the address an earlier run wrote' in out['text'], name == 'new')


@unittest.skipUnless(base.HAVE_PWSH, 'pwsh not installed')
class WindowsRelayAddressTest(RelayRules):
    def test_ipv6_addresses_are_judged_by_what_they_are(self):
        good = {'2001:0db8::1': '2001:db8::1', '2001:DB8::1': '2001:db8::1', '2001:db8::7': '2001:db8::7',
                '2001:db8:0:0:0:0:0:9': '2001:db8::9'}
        bad = ('::5', '::203.0.113.5', '64::1', 'fe80::1', 'FE80::1', '::1', '2001:db8::1%5',
               '2001:db8::00001')
        outs = self.run_all({ip: {'env': None, 'public_ip': ip} for ip in (*good, *bad)})
        for ip, out in outs.items():
            with self.subTest(address=ip):
                self.ok(out)
                new = base.env_lines(out['env'])
                self.assertEqual(new['TURN_EXTERNAL_IP'], [ip])
                self.assertEqual(out['result']['RelayOn'], ip in good)
                self.assertEqual(new.get('WABI_TURN_URI'), [f'turn:[{good[ip]}]:3478'] if ip in good else None)

    def test_the_wrong_half_of_a_pair_is_named(self):
        out = self.ok(self.run_all({'one': {'env': None, 'public_ip': f'{self.PUBLIC}/10.0.0.05'}})['one'])
        self.assertIn('Call relay: off. 10.0.0.05 is not written as a plain IP address', out['text'])


@unittest.skipUnless(base.HAVE_PWSH, 'pwsh not installed')
class WindowsStartCommandTest(RelayRules):
    CHOSE_NOT = 'you chose not to run the bundled relay'
    CANNOT_USE = 'the address you gave is one the bundled relay cannot use'

    def test_the_start_command_starts_the_relay_when_it_can_be_used(self):
        by_hand = f'{self.KEYS}WABI_TURN_ENABLED=true\nWABI_TURN_URI='
        # (the run, whether the command starts coturn, the warning beside it)
        cases = {
            'public address': ({'env': None}, True, None),
            'private address': ({'env': None, 'public_ip': PRIVATE}, False, None),
            'no address': ({'env': None, 'public_ip': ''}, False, None),
            'not chosen': ({'env': None, 'enable_turn': False}, False, None),
            'on by hand, not chosen': ({'env': f'{by_hand}{self.URI}\n', 'enable_turn': False}, False, self.CHOSE_NOT),
            'on by hand elsewhere, private address': (
                {'env': f'{by_hand}turn:198.51.100.9:3478\n', 'public_ip': PRIVATE}, False, self.CANNOT_USE),
            # A name may be this PC's, so the command goes on starting coturn.
            'on by hand at a name': ({'env': f'{by_hand}turn:wabi.example:3478\n', 'public_ip': PRIVATE}, True, None),
            # These relays run on this PC today: the command must go on starting them.
            'on by hand at this private address': (
                {'env': f'{by_hand}turn:{PRIVATE}:3478\n', 'public_ip': PRIVATE}, True, None),
            'on by this script, no answer': ({'env': self.KEYS + self.OWN_RELAY, 'public_ip': ''}, True, None),
            'on by hand, no answer': (
                {'env': f'{by_hand}turn:{PRIVATE}:3478\nTURN_EXTERNAL_IP={PRIVATE}\n', 'public_ip': ''}, True, None),
            'switch not plain': ({'env': f'{self.KEYS}WABI_TURN_ENABLED=${{RELAY}}\n', 'public_ip': ''}, True, None),
        }
        outs = self.run_all({name: case for name, (case, *_) in cases.items()})
        for name, (_, starts, warning) in cases.items():
            with self.subTest(case=name):
                out = self.ok(outs[name])
                commands = [step['Text'].strip() for step in out['next_steps'] if ' up -d --build' in step['Text']]
                self.assertEqual(commands, [f'docker compose {"--profile turn " if starts else ""}up -d --build'])
                for words in (self.CHOSE_NOT, self.CANNOT_USE):
                    self.assertEqual(words in out['text'], words == warning)


@unittest.skipUnless(base.HAVE_PWSH, 'pwsh not installed')
class WindowsRunAgainTest(RelayRules):
    """The same .env run through the script more than once, as people do."""

    def assert_second_run_is_quiet(self, tmp_path, root, before_second=None):
        first = base.run_in_root(tmp_path, root, self.PUBLIC, True)
        self.assertEqual(first['code'], 0, first['stderr'][-2000:])
        if before_second:
            before_second()
        text, frontend = (root / '.env').read_bytes(), (root / 'frontend/.env').read_bytes()
        copies = sorted(p.name for p in root.rglob('*.bak-*'))
        second = base.run_in_root(tmp_path, root, self.PUBLIC, True)
        self.assertEqual(second['code'], 0, second['stderr'][-2000:])
        self.assertTrue(second['env'] == text and second['frontend_env'] == frontend, 'the second run changed a file')
        self.assertEqual(sorted(p.name for p in root.rglob('*.bak-*')), copies, 'the second run made a copy')
        return second

    OLD = '# my note\nJWT_SECRET={jwt}\nTURN_HMAC_KEY={key}\nFOO=bar\n'

    def test_twice_in_a_row_and_with_windows_line_ends_and_after_an_edit(self):
        old = self.OLD.format(jwt=base.FAKE_JWT_SECRET, key=base.FAKE_RELAY_KEY)
        edits = {'': None, 'LF': old, 'CRLF': old.replace('\n', '\r\n'), 'edited': old}
        for name, text in edits.items():
            with self.subTest(case=name), tempfile.TemporaryDirectory(prefix='wabi-win-again-') as tmp:
                tmp_path = pathlib.Path(tmp)
                root = base.make_root(tmp_path, text)

                def edit():
                    raw = (root / '.env').read_bytes()
                    (root / '.env').write_bytes(
                        raw.replace(b'WABI_TURN_ENABLED=true', b'WABI_TURN_ENABLED=False # quiet week') + b'MINE=kept\n')
                out = self.assert_second_run_is_quiet(tmp_path, root, edit if name == 'edited' else None)
                if text:
                    self.assertTrue(all(line.encode() in out['env'] for line in text.splitlines(True)),
                                    'a line somebody wrote is gone')
                if name == 'CRLF':
                    self.assertEqual(out['env'].count(b'\n'), out['env'].count(b'\r\n'))
                if name == 'edited':
                    self.assertIn(b'MINE=kept\n', out['env'])
                    self.assertFalse(out['json']['Result']['RelayOn'])


if __name__ == '__main__':
    unittest.main()
