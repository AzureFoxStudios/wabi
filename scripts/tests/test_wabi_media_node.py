from __future__ import annotations

import base64
from collections import Counter
from contextlib import contextmanager, suppress
import hashlib
import hmac
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import importlib.util
import itertools
import json
import os
from pathlib import Path
import pathlib
import socket
import subprocess
import sys
import tempfile
import time
import threading
from types import SimpleNamespace
import unittest
from unittest import mock
import uuid

SCRIPT = Path(__file__).resolve().parents[1] / "wabi-media-node.py"
SPEC = importlib.util.spec_from_file_location("wabi_media_node", SCRIPT)
assert SPEC and SPEC.loader
media_node = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(media_node)


def decode_jwt_payload(token: str) -> dict:
    parts = token.split(".")
    assert len(parts) == 3
    payload = parts[1] + "=" * (-len(parts[1]) % 4)
    return json.loads(base64.urlsafe_b64decode(payload.encode("ascii")))


# LiveKit's answer shapes, captured on 22 December 2026 from its own generated
# RoomService with LiveKit's default server options. livekit-server v1.13.6, the
# version docker-compose.yml pins, takes it from livekit/protocol 17c16cf496fd
# (livekit/livekit v1.13.6 go.mod). The sources, at raw.githubusercontent.com:
#   livekit/protocol 17c16cf496fd livekit/livekit_room.twirp.go, the protojson
#     MarshalOptions: field names as in the .proto file, unset fields are sent,
#     and protojson writes an int64 as a string;
#   livekit/protocol 17c16cf496fd protobufs/livekit_models.proto, ParticipantInfo:
#     joined_at is in seconds, joined_at_ms in milliseconds.
# A participant who has gone is a 404 with code not_found, and a room LiveKit does
# not have is a 200 with an empty list (livekit/livekit v1.13.6
# pkg/service/roomservice.go and localstore.go). No running LiveKit server was tried.


def livekit_participant(person):
    """One fixture entry, {'identity': ..., 'joinedAt': seconds}, as LiveKit sends it.

    Without joinedAt both times are "0", because LiveKit sends unset fields. Any
    other key replaces LiveKit's own value, so a test can send an odd one; a key
    set to None is left out.
    """
    given = dict(person)
    joined = given.pop("joinedAt", 0)
    answer = {
        "sid": "PA_x", "identity": "", "state": "ACTIVE", "tracks": [], "metadata": "",
        "joined_at": str(joined), "joined_at_ms": str(joined * 1000), "name": "", "version": 0,
        "permission": None, "region": "", "is_publisher": False, "kind": "STANDARD",
        "attributes": {}, "disconnect_reason": "UNKNOWN_REASON", "kind_details": [],
        "data_tracks": [], "client_protocol": 0, "capabilities": [],
    }
    answer.update(given)
    for key in [key for key, value in given.items() if value is None]:
        del answer[key]
    return answer


def livekit_room(name):
    """One live room as LiveKit's ListRooms sends it."""
    return {
        "sid": "RM_x", "name": name, "empty_timeout": 0, "departure_timeout": 0,
        "max_participants": 0, "creation_time": "1765600000", "creation_time_ms": "0",
        "turn_password": "", "enabled_codecs": [], "metadata": "", "num_participants": 2,
        "num_publishers": 0, "active_recording": False, "version": None,
    }


@contextmanager
def permission_server(response_body=None, redirect=None, rooms=None, participants=None,
                      not_found=(), fail_remove=False, sleep_seconds=0.0, answers=None):
    """A stand-in for LiveKit's Twirp RoomService.

    Nobody can run a real LiveKit server here, so this answers the three calls
    the node makes from fixed lists, in the shapes captured above: ListRooms
    returns the live rooms, ListParticipants returns each room's participants
    (dicts with identity and an optional joinedAt), and RemoveParticipant records
    what was asked and answers 404 not_found for names in `not_found`.
    `fail_remove` makes every removal answer 500. Every other path answers with
    `response_body`, or else with one UpdateParticipant answer for the
    permission tests.

    `answers` replaces the answer of a method: {method: (status, raw bytes)}. A
    status of None sends the bytes alone, which is not HTTP. A function of the
    request body may stand there instead; it returns such a pair, or None for the
    usual answer. A RoomService path behind a prefix gets LiveKit's plain 404.
    """
    attempts = []
    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            method = self.path.rsplit("/", 1)[-1]
            attempts.append((self.path, dict(self.headers), body))
            if redirect:
                self.send_response(307)
                self.send_header("Location", redirect)
                self.end_headers()
                return
            if sleep_seconds:
                time.sleep(sleep_seconds)
            status, payload, raw = 200, None, None
            answer = (answers or {}).get(method)
            if callable(answer):
                answer = answer(body)
            if not self.path.startswith("/twirp/") and "/twirp/" in self.path:
                status, raw = 404, b"404 page not found\n"
            elif answer is not None:
                status, raw = answer
            elif method == "ListRooms":
                payload = {"rooms": [livekit_room(name) for name in rooms or []]}
            elif method == "ListParticipants":
                payload = {"participants": [livekit_participant(person) for person
                    in (participants or {}).get(body.get("room"), [])]}
            elif method == "RemoveParticipant":
                identity = body.get("identity")
                if fail_remove:
                    status, payload = 500, {}
                elif identity in not_found:
                    status, payload = 404, {"code": "not_found",
                                            "msg": "twirp error unknown: participant does not exist"}
                else:
                    payload = {}
            elif response_body is None:
                payload = {"identity": "user:42"}
            if raw is None:
                raw = response_body if payload is None else json.dumps(payload).encode()
            if status is not None:
                self.send_response(status)
                self.end_headers()
            self.wfile.write(raw)
        def log_message(self, *_args):
            pass
    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    # Many tests start one: a short poll keeps shutdown() from waiting half a second.
    thread = threading.Thread(target=server.serve_forever, args=(0.02,), daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}", attempts
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


class MediaNodeControllerTests(unittest.TestCase):
    def profile_config(self):
        return {
            "name": "Test Node",
            "provider": "livekit",
            "sfuEndpoint": "wss://calls.example.test/",
            "region": "test-region",
            "sharing": "shared",
            "capacity": {
                "maxRooms": 10,
                "maxParticipants": 100,
                "maxParticipantsPerRoom": 50,
            },
            "authorities": [{"url": "https://a.example.test", "pairingToken": "once"}],
        }

    def test_profile_normalizes_endpoint_and_advertises_unknown_occupancy(self):
        profile = media_node.MediaProfile(self.profile_config())
        self.assertEqual(profile.provider, "livekit")
        self.assertEqual(profile.sfu_endpoint, "wss://calls.example.test")
        ad = profile.advertisement()
        self.assertEqual(ad["sharing"], "shared")
        self.assertEqual(ad["maxParticipants"], 100)
        self.assertIsNone(ad["activeRooms"])
        self.assertIsNone(ad["activeParticipants"])

    def test_duplicate_authority_urls_are_rejected(self):
        config = self.profile_config()
        config["authorities"].append({"url": "https://a.example.test/"})
        with self.assertRaises(media_node.ControllerError):
            media_node.validate_config(config)

    def test_pairing_store_keeps_physical_key_and_independent_authorities(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "pairings.json"
            store = media_node.PairingStore(path)
            key = store.physical_public_key
            store.put(
                "https://a.example.test",
                {
                    "authorityUrl": "https://a.example.test",
                    "authorityNodeId": "authority-a",
                    "nodeId": "node-a",
                    "nodeSecret": "secret-a",
                    "displayName": "A",
                },
            )
            store.put(
                "https://b.example.test",
                {
                    "authorityUrl": "https://b.example.test",
                    "authorityNodeId": "authority-b",
                    "nodeId": "node-b",
                    "nodeSecret": "secret-b",
                    "displayName": "B",
                },
            )

            reopened = media_node.PairingStore(path)
            self.assertEqual(reopened.physical_public_key, key)
            self.assertEqual(reopened.get("https://a.example.test")["nodeSecret"], "secret-a")
            self.assertEqual(reopened.get("https://b.example.test")["nodeSecret"], "secret-b")
            self.assertNotEqual(
                reopened.get("https://a.example.test")["nodeSecret"],
                reopened.get("https://b.example.test")["nodeSecret"],
            )

    def test_pair_authority_uses_stable_physical_key_and_does_not_store_token(self):
        config = self.profile_config()
        profile = media_node.MediaProfile(config)
        authority = config["authorities"][0]
        with tempfile.TemporaryDirectory() as tmp:
            store = media_node.PairingStore(Path(tmp) / "pairings.json")
            response = {
                "node": {"nodeId": "node-a"},
                "nodeSecret": "secret-a",
                "authorityNodeId": "authority-a",
            }
            with mock.patch.object(media_node, "http_json", return_value=response) as request:
                pairing = media_node.pair_authority(authority, profile, store)

            sent = request.call_args.args[2]
            self.assertEqual(sent["publicKey"], store.physical_public_key)
            self.assertEqual(pairing["nodeSecret"], "secret-a")
            persisted = json.loads((Path(tmp) / "pairings.json").read_text())
            self.assertNotIn("pairingToken", json.dumps(persisted))

    def test_activate_room_uses_node_secret_and_tenant_scoped_name(self):
        config = self.profile_config()
        profile = media_node.MediaProfile(config)
        stop = __import__("threading").Event()
        session = media_node.AuthoritySession(
            {"name": "A"},
            {
                "authorityUrl": "https://a.example.test",
                "nodeId": "node-a",
                "nodeSecret": "secret-a",
                "authorityNodeId": "authority-a",
            },
            profile,
            stop,
        )
        with mock.patch.object(media_node, "http_json", return_value={}) as request:
            result = session.activate_room(
                {
                    "roomId": "room-local",
                    "tenantNamespace": "tenant-opaque",
                    "externalRoomName": "wabi-tenant-opaque-room-local",
                    "assignedNodeId": "node-a",
                }
            )

        self.assertEqual(result["externalRoomName"], "wabi-tenant-opaque-room-local")
        self.assertEqual(request.call_args.args[3]["x-wabi-node-secret"], "secret-a")
        self.assertIn("/api/media/rooms/room-local/active", request.call_args.args[1])

    def test_activate_room_rejects_job_targeted_at_other_node(self):
        profile = media_node.MediaProfile(self.profile_config())
        session = media_node.AuthoritySession(
            {},
            {
                "authorityUrl": "https://a.example.test",
                "nodeId": "node-a",
                "nodeSecret": "secret-a",
                "authorityNodeId": "authority-a",
            },
            profile,
            __import__("threading").Event(),
        )
        # Only the node is wrong: the room is one this pairing may act in.
        job = {
            "roomId": "room-local",
            "tenantNamespace": "tenant-a",
            "externalRoomName": "wabi-tenant-a-room-local",
            "assignedNodeId": "node-b",
            "identity": "user:42:device:a",
        }
        for run in (session.activate_room, session.mint_token):
            with self.subTest(job=run.__name__), mock.patch.object(media_node, "http_json") as request:
                with self.assertRaisesRegex(media_node.ControllerError, "targeted at a different node"):
                    run(job)
                request.assert_not_called()

    def test_livekit_token_is_scoped_to_exact_room_identity_and_grants(self):
        with mock.patch.dict(
            os.environ,
            {"LIVEKIT_API_KEY": "test-key", "LIVEKIT_API_SECRET": "test-secret"},
            clear=False,
        ):
            profile = media_node.MediaProfile(self.profile_config())
            before = int(time.time())
            result = profile.mint_livekit_token(
                {
                    "externalRoomName": "wabi-tenant-123-room-456",
                    "identity": "user:42:device:abc",
                    "displayName": "Alice",
                    "ttlSeconds": 900,
                    "grants": {
                        "canPublish": False,
                        "canSubscribe": True,
                        "canPublishData": True,
                        "canPublishSources": ["microphone", "camera"],
                    },
                }
            )

        claims = decode_jwt_payload(result["token"])
        self.assertEqual(claims["iss"], "test-key")
        self.assertEqual(claims["sub"], "user:42:device:abc")
        self.assertEqual(claims["name"], "Alice")
        self.assertEqual(claims["video"]["room"], "wabi-tenant-123-room-456")
        self.assertTrue(claims["video"]["roomJoin"])
        self.assertFalse(claims["video"]["canPublish"])
        self.assertTrue(claims["video"]["canSubscribe"])
        self.assertEqual(claims["video"]["canPublishSources"], [])
        self.assertGreaterEqual(claims["exp"], before + 895)
        self.assertLessEqual(claims["exp"], before + 905)
        self.assertEqual(result["roomName"], "wabi-tenant-123-room-456")
        self.assertEqual(result["url"], "wss://calls.example.test")

    def test_permission_refresh_rejects_unknown_sources_before_http(self):
        with mock.patch.dict(os.environ, {"LIVEKIT_API_KEY": "test-key", "LIVEKIT_API_SECRET": "test-secret"}):
            profile = media_node.MediaProfile(self.profile_config())
            with mock.patch.object(media_node, "build_opener") as request:
                with self.assertRaises(media_node.ControllerError):
                    profile.update_livekit_permissions({
                        "externalRoomName": "opaque", "identity": "user:42:device:abc",
                        "grants": {"canPublish": True, "canSubscribe": False, "canPublishData": True,
                                   "canPublishSources": ["camera", "not-real"]},
                    })
                request.assert_not_called()

    def test_shared_livekit_node_rejects_placeholder_root_credentials(self):
        with mock.patch.dict(
            os.environ,
            {"LIVEKIT_API_KEY": "disabled", "LIVEKIT_API_SECRET": "disabled"},
            clear=False,
        ):
            profile = media_node.MediaProfile(self.profile_config())
            with self.assertRaises(media_node.ControllerError):
                profile.ensure_token_signing_ready()

    def permission_session(self, endpoint, store=None):
        config = self.profile_config()
        config["sfuEndpoint"] = endpoint
        with mock.patch.dict(os.environ, {
            "LIVEKIT_API_KEY": "test-key", "LIVEKIT_API_SECRET": "test-secret"
        }):
            profile = media_node.MediaProfile(config)
        session = media_node.AuthoritySession({}, {
            "authorityUrl": "https://authority.example.test", "nodeId": "node-a",
            "nodeSecret": "node-secret", "authorityNodeId": "authority-a"
        }, profile, threading.Event(), store)
        return session

    def test_room_admin_refuses_other_community_rooms(self):
        """A shared node serves only the rooms of the community that paired it.

        f3c... s1-node-room-admin-stays-in-own-community. Room names are built
        as wabi-<tenant>-<roomId> by the server (media/mod.rs:318-349), so a job
        naming another community's tenant is one this node must not act on.
        """
        with permission_server() as (endpoint, received):
            session = self.permission_session(endpoint)

            # (a) minting a token for another community's room fails.
            mint = {"operation": "mint_token", "assignedNodeId": "node-a",
                    "tenantNamespace": "tenant-a", "roomId": "room-1",
                    "externalRoomName": "wabi-tenant-b-room-1",
                    "identity": "user:42", "ttlSeconds": 900,
                    "grants": {"canPublish": True, "canSubscribe": True,
                               "canPublishData": True, "canPublishSources": ["camera"]}}
            with self.assertRaises(media_node.ControllerError):
                session.mint_token(mint)

            # (b) changing grants in another community's room touches nothing.
            payload = self.permission_payload()
            payload.update({"tenantNamespace": "tenant-a", "roomId": "room-local"})
            payload["externalRoomName"] = "wabi-tenant-b-room-local"
            with self.assertRaises(media_node.ControllerError):
                session.update_participant_permissions(payload)
        self.assertEqual(received, [], "the stand-in received a request for another community's room")

    def test_a_pairing_stays_bound_to_the_first_community(self):
        """(c) The saved community wins over a later, different one."""
        with permission_server() as (endpoint, received):
            directory = tempfile.mkdtemp()
            self.addCleanup(lambda: subprocess.run(["rm", "-rf", directory]))
            store = media_node.PairingStore(pathlib.Path(directory) / "pairings.json")
            session = self.permission_session(endpoint, store=store)

            good = {"operation": "mint_token", "assignedNodeId": "node-a",
                    "tenantNamespace": "tenant-a", "roomId": "room-1",
                    "externalRoomName": "wabi-tenant-a-room-1",
                    "identity": "user:42", "ttlSeconds": 900,
                    "grants": {"canPublish": True, "canSubscribe": True,
                               "canPublishData": True, "canPublishSources": ["camera"]}}
            session.mint_token(good)
            saved = store.get(session.url)
            self.assertEqual(saved["tenantNamespace"], "tenant-a")

            other = dict(good, tenantNamespace="tenant-b",
                         externalRoomName="wabi-tenant-b-room-1")
            with self.assertRaises(media_node.ControllerError):
                session.mint_token(other)
            # The file still says the first community, and no second one was saved.
            self.assertEqual(store.get(session.url)["tenantNamespace"], "tenant-a")
            self.assertEqual(len(received), 0, "no request should reach the stand-in")

    def test_tenant_namespace_matches_the_server_rule(self):
        """(d) The literals of media/mod.rs tenant_room_names_strip_unsafe_punctuation."""
        # The server's own test (media/mod.rs:432) asserts exactly this name.
        self.assertEqual(media_node.expected_room_name("tenant @ 01", "room-123"),
                         "wabi-tenant---01-room-123")
        name = media_node.expected_room_name("tenant @ 01", "room-123")
        self.assertNotIn("@", name)
        self.assertNotIn("/", name)
        for value, expected in (
            ("  Tenant-A  ", "tenant-a"),
            ("", "tenant"),
            ("---", "tenant"),
            ("a" * 60, "a" * 48),
            ("a b", "a-b"),
            ("a/b", "a-b"),
            ("日本語", "tenant"),
            ("Ünïcode", "n-code"),  # the leading dash is stripped, as the Rust does
        ):
            with self.subTest(value=value):
                self.assertEqual(media_node.normalize_tenant_namespace(value), expected)

    # The expected values of the next two tests are written by hand from reading
    # media/mod.rs:318-337. Nothing in this repository runs the Rust rule.
    def test_namespace_trims_only_what_the_server_trims(self):
        normalize = media_node.normalize_tenant_namespace
        only_python = {"\x1c", "\x1d", "\x1e", "\x1f"}
        for char in sorted(only_python):
            with self.subTest(kept=hex(ord(char))):
                # The server keeps it, turns it into a dash and counts it.
                self.assertEqual(normalize(char + "a" * 48), "a" * 47)
        self.assertEqual(normalize("a\x1fb"), "a-b")
        self.assertEqual(len(set(media_node.RUST_WHITESPACE)), 25)
        for char in media_node.RUST_WHITESPACE:
            with self.subTest(trimmed=hex(ord(char))):
                self.assertEqual(normalize(char + "a" * 48), "a" * 48)
                self.assertEqual(normalize("a" * 48 + char), "a" * 48)
        python_whitespace = {chr(code) for code in range(0x110000) if chr(code).isspace()}
        self.assertEqual(python_whitespace - set(media_node.RUST_WHITESPACE), only_python)

    def test_namespace_rule_edge_cases(self):
        for value, expected in (
            ("a_b", "a_b"),
            ("A-B_c", "a-b_c"),
            (" " + "a" * 48, "a" * 48),  # trimmed before the cut
            ("-" * 10 + "a" * 48, "a" * 38),  # cut before the dashes are stripped
        ):
            with self.subTest(value=value):
                self.assertEqual(media_node.normalize_tenant_namespace(value), expected)

    def permission_payload(self):
        # tenantNamespace and roomId are what the node checks the room name
        # against (s1-node-room-admin-stays-in-own-community); the name below is
        # the server's own form for them.
        return {"operation": "update_participant_permissions", "assignedNodeId": "node-a",
            "tenantNamespace": "tenant-a",
            "roomId": "room-local", "externalRoomName": "wabi-tenant-a-room-local",
            "identity": "user:42", "grants": {"canPublish": False,
                "canSubscribe": False, "canPublishData": False,
                "canPublishSources": ["microphone"]}}

    def test_permission_job_uses_real_rpc_and_room_scoped_signature(self):
        with permission_server() as (endpoint, received):
            session = self.permission_session(endpoint)
            payload = self.permission_payload()
            # A job must not redirect backend credentials to a chosen endpoint.
            payload["sfuEndpoint"] = "https://untrusted.example.test"
            with mock.patch.object(session, "report_job") as report:
                session.handle_job({"jobId": "job-1", "kind": "media_relay", "payload": payload})
            report.assert_called_once_with("job-1", True, result_payload={
                "updated": True, "identity": "user:42", "roomName": "wabi-tenant-a-room-local"})
        self.assertEqual(len(received), 1)
        path, headers, body = received[0]
        self.assertEqual(path, "/twirp/livekit.RoomService/UpdateParticipant")
        self.assertEqual(body, {"room": payload["externalRoomName"], "identity": "user:42",
            "permission": {"canPublish": False, "canSubscribe": False,
                "canPublishData": False, "canPublishSources": []}})
        token = headers["Authorization"].removeprefix("Bearer ")
        claims = decode_jwt_payload(token)
        self.assertEqual(claims["video"], {"roomAdmin": True, "room": payload["externalRoomName"]})
        self.assertEqual(claims["exp"] - claims["iat"], 60)
        first, second, signature = token.split(".")
        expected = base64.urlsafe_b64encode(hmac.new(b"test-secret",
            f"{first}.{second}".encode(), hashlib.sha256).digest()).decode().rstrip("=")
        self.assertEqual(signature, expected)

    def test_permission_rpc_refuses_redirect_without_credential_replay(self):
        with permission_server() as (other, replayed):
            with permission_server(redirect=other + "/escape") as (endpoint, received):
                session = self.permission_session(endpoint)
                with mock.patch.object(session, "report_job") as report:
                    with self.assertRaises(media_node.ControllerError):
                        session.handle_job({"jobId": "job-1", "kind": "media_relay",
                            "payload": self.permission_payload()})
                self.assertFalse(report.call_args.args[1])
        self.assertEqual(len(received), 1)
        self.assertEqual(replayed, [])

    def test_permission_rpc_requires_matching_node_strict_grants_and_bounded_identity_response(self):
        with permission_server() as (endpoint, received):
            session = self.permission_session(endpoint)
            for change in ["node", "boolean", "source"]:
                payload = self.permission_payload()
                if change == "node":
                    payload["assignedNodeId"] = "node-b"
                elif change == "boolean":
                    payload["grants"]["canPublish"] = "false"
                else:
                    payload["grants"]["canPublishSources"] = ["invented"]
                with self.assertRaises(media_node.ControllerError):
                    session.update_participant_permissions(payload)
            self.assertEqual(received, [])
        for raw in [b'{"identity":"someone-else"}', b"not JSON",
                    b"x" * (media_node.MAX_PERMISSION_RESPONSE_BYTES + 1)]:
            with permission_server(response_body=raw) as (endpoint, _received):
                with self.assertRaises(media_node.ControllerError):
                    self.permission_session(endpoint).update_participant_permissions(self.permission_payload())

    # LiveKit's answer for somebody who is not in the room.
    ABSENT = {"UpdateParticipant": (404, b'{"code":"not_found","msg":"participant does not exist"}')}

    def test_a_grant_change_for_the_bare_account_name_is_done_when_nobody_has_it(self):
        """The server sends one such job with every mute and signs join tokens for
        devices only. As a failure it holds up everybody's join tokens."""
        with permission_server(answers=self.ABSENT) as (endpoint, received):
            session = self.permission_session(endpoint)
            with mock.patch.object(session, "report_job") as report, \
                    mock.patch.object(media_node, "log") as log:
                session.handle_job({"jobId": "job-1", "kind": "media_relay", "payload": self.permission_payload()})
        report.assert_called_once_with("job-1", True, result_payload={
            "updated": False, "notPresent": True, "identity": "user:42",
            "roomName": "wabi-tenant-a-room-local"})
        self.assertEqual(len(received), 1)
        self.assertNotIn("updated participant permissions", log.call_args.args[0])

    def test_a_grant_change_for_an_absent_device_is_tried_again(self):
        """The device can still join with a token from before the mute."""
        with permission_server(answers=self.ABSENT) as (endpoint, _received):
            session = self.permission_session(endpoint)
            for identity in ("user:42:device:a", "user:42:", "user:42x", "user:", "guest:42", "user:\u0664\u0662"):
                with self.subTest(identity=identity), self.assertRaisesRegex(
                        media_node.ControllerError, "not in the LiveKit room") as refused:
                    session.update_participant_permissions(dict(self.permission_payload(), identity=identity))
                self.assertNotIn("42", str(refused.exception))
        # Any other 404 says nothing about the participant.
        with permission_server(answers={"UpdateParticipant": (404, b'{"code":"bad_route"}')}) as (endpoint, _received):
            with self.assertRaisesRegex(media_node.ControllerError, "HTTP 404"):
                self.permission_session(endpoint).update_participant_permissions(self.permission_payload())

    def test_a_server_that_signs_bare_account_names_keeps_the_retry(self):
        """Older Wabi servers did, so somebody can still join as 'user:42'."""
        with permission_server(answers=self.ABSENT) as (endpoint, _received):
            session = self.permission_session(endpoint)
            token = dict(self.permission_payload(), operation="mint_token")
            session.mint_token(dict(token, identity="user:7:device:a"))
            self.assertFalse(session.update_participant_permissions(self.permission_payload())["updated"])
            session.mint_token(dict(token, identity="user:7"))
            with self.assertRaisesRegex(media_node.ControllerError, "not in the LiveKit room"):
                session.update_participant_permissions(self.permission_payload())

    def test_permission_rpc_maps_allowed_sources_to_protocol_enum(self):
        with permission_server() as (endpoint, received):
            payload = self.permission_payload()
            payload["grants"]["canPublish"] = True
            payload["grants"]["canPublishSources"] = ["microphone", "screen_share"]
            self.permission_session(endpoint).update_participant_permissions(payload)
        self.assertEqual(received[0][2]["permission"]["canPublishSources"],
            ["MICROPHONE", "SCREEN_SHARE"])

    def test_authority_requests_refuse_credential_redirects_and_oversized_responses(self):
        with permission_server() as (other, replayed):
            with permission_server(redirect=other + "/escape") as (endpoint, received):
                with self.assertRaises(media_node.HttpStatusError) as error:
                    media_node.http_json("POST", endpoint, {"nodeSecret":"fixture-secret"},
                        {"x-wabi-node-secret":"fixture-secret"})
                self.assertNotIn("fixture-secret", str(error.exception))
        self.assertEqual(len(received), 1)
        self.assertEqual(replayed, [])
        with permission_server(response_body=b"x" * (media_node.MAX_PERMISSION_RESPONSE_BYTES + 1)) as (endpoint, _):
            with self.assertRaises(media_node.ControllerError) as oversized:
                media_node.http_json("POST", endpoint, {})
        self.assertIn("too large", str(oversized.exception))


A_URL, B_URL = "https://a.example.test", "https://b.example.test"
A_HEX, B_HEX = "a0" * 16, "b0" * 16
A_NS, B_NS = f"tenant-{A_HEX}", f"tenant-{B_HEX}"
A_UUID = "00000000-0000-4000-8000-00000000a001"
B_UUID = "00000000-0000-4000-8000-00000000b001"
A_ROOM_ID, B_ROOM_ID = f"room-{A_UUID}", f"room-{B_UUID}"
A_ROOM = f"wabi-{A_NS}-{A_ROOM_ID}"
B_ROOM = f"wabi-{B_NS}-{B_ROOM_ID}"
ALL_GRANTS = {"canPublish": True, "canSubscribe": True, "canPublishData": True,
              "canPublishSources": ["microphone", "camera", "screen_share", "screen_share_audio"]}
LISTEN_ONLY = {"canPublish": False, "canSubscribe": True, "canPublishData": True,
               "canPublishSources": []}
DENY_ALL = {"canPublish": False, "canSubscribe": False, "canPublishData": False,
            "canPublishSources": []}


class MediaNodeOwnCommunityTests(unittest.TestCase):
    """A shared node keeps every pairing inside the rooms of its own community.

    The three payload builders write the key sets today's Wabi server writes
    (api/media.rs submit_media_operation, api/media_permissions.rs); the ids have
    the shape it generates, room-<uuid> and tenant-<32 hex>. No Wabi server and
    no LiveKit runs here.
    """

    def setUp(self):
        self.lines = []
        capture = mock.patch.object(media_node, "log", self.lines.append)
        capture.start()
        self.addCleanup(capture.stop)

    def profile(self, endpoint="wss://calls.example.test"):
        with mock.patch.dict(os.environ, {
            "LIVEKIT_API_KEY": "test-key", "LIVEKIT_API_SECRET": "test-secret"
        }):
            return media_node.MediaProfile({
                "name": "Test Node", "provider": "livekit", "sfuEndpoint": endpoint,
                "region": "test-region", "sharing": "shared",
                "capacity": {"maxRooms": 10, "maxParticipants": 100,
                             "maxParticipantsPerRoom": 50},
            })

    def store(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        return media_node.PairingStore(Path(directory.name) / "pairings.json")

    def session(self, store, url, name="Alpha", endpoint="wss://calls.example.test"):
        """A session on a pairing the store already holds, as main() builds it."""
        return media_node.AuthoritySession(
            {"name": name}, store.get(url), self.profile(endpoint), threading.Event(), store)

    def paired(self, store, url, node_id, name="Alpha", endpoint="wss://calls.example.test"):
        """The five keys pair_authority writes, then a session on them."""
        store.put(url, {"authorityUrl": url, "authorityNodeId": f"authority-of-{node_id}",
                        "nodeId": node_id, "nodeSecret": f"secret-of-{node_id}",
                        "displayName": name})
        return self.session(store, url, name, endpoint)

    def server_activate(self, namespace, room_id, room, node_id):
        return {"operation": "activate_room", "tenantNamespace": namespace, "roomId": room_id,
                "externalRoomName": room, "channelId": "channel-1", "assignedNodeId": node_id,
                "maxParticipants": 50}

    def server_mint(self, namespace, room_id, room, node_id, grants=ALL_GRANTS):
        return dict(self.server_activate(namespace, room_id, room, node_id),
                    operation="mint_token", identity="user:42:device:0123456789abcdef",
                    displayName="alice", ttlSeconds=60, grants=dict(grants))

    def server_permission(self, namespace, room_id, room, node_id, grants=ALL_GRANTS):
        return {"operation": "update_participant_permissions", "tenantNamespace": namespace,
                "roomId": room_id, "externalRoomName": room, "channelId": "channel-1",
                "assignedNodeId": node_id, "identity": "user:42", "grants": dict(grants)}

    def report_of(self, session, payload):
        """What the Authority is told about one job, as (success, result, error)."""
        with mock.patch.object(session, "report_job") as report:
            with suppress(Exception):  # handle_job reports it, then raises it again
                session.handle_job({"jobId": "job-1", "kind": "media_relay", "payload": payload})
        report.assert_called_once()
        return (report.call_args.args[1], report.call_args.kwargs.get("result_payload"),
                report.call_args.kwargs.get("error_message"))

    def write_saved_community(self, path, url, value):
        """Change one saved community in the file, as a hand edit would."""
        content = json.loads(path.read_text(encoding="utf-8"))
        content["pairings"][url]["tenantNamespace"] = value
        path.write_text(json.dumps(content), encoding="utf-8")

    def test_a_room_id_cannot_carry_part_of_another_communitys_name(self):
        """A roomId is a room, never the tail of another community's namespace."""
        for namespace, room_id in (
            ("tenant", f"{A_HEX}-{A_ROOM_ID}"),
            ("@", f"{A_HEX}-{A_ROOM_ID}"),
            (" ", f"{A_HEX}-{A_ROOM_ID}"),
            ("TENANT", f"{A_HEX}-{A_ROOM_ID}"),
            (f"{A_NS}-room", A_UUID),
        ):
            with self.subTest(namespace=namespace):
                # These two fields rebuild community A's exact room name.
                self.assertEqual(media_node.expected_room_name(namespace, room_id), A_ROOM)
                store = self.store()
                self.paired(store, A_URL, "node-a").mint_token(
                    self.server_mint(A_NS, A_ROOM_ID, A_ROOM, "node-a"))
                other = self.paired(store, B_URL, "node-b", name="Beta")
                with self.assertRaises(media_node.ControllerError) as refused:
                    other.mint_token(self.server_mint(namespace, room_id, A_ROOM, "node-b"))
                self.assertNotIn(A_ROOM, str(refused.exception))
                self.assertNotIn(A_HEX, str(refused.exception))
                self.assertNotIn("tenantNamespace", store.get(B_URL))

    def test_only_room_ids_of_the_servers_form_are_accepted(self):
        for room_id in [f"room-{uuid.uuid4()}" for _ in range(3)] + ["room-1", "room-local"]:
            with self.subTest(accepted=room_id):
                self.assertTrue(media_node.is_server_room_id(room_id))
        for room_id in ("", "room-", "room", "ROOM-1", "x", str(uuid.uuid4()),
                        "a0a0-room-1", "room-1-room-2", "room-room-1"):
            with self.subTest(refused=room_id):
                self.assertFalse(media_node.is_server_room_id(room_id))

        # Why the form is enough: no accepted roomId lets two different
        # communities build one room name, whatever they are called.
        tokens = ["room-", "room", "-", "a", "tenant"]
        strings = {"".join(parts) for count in range(1, 5)
                   for parts in itertools.product(tokens, repeat=count)}
        room_ids = [value for value in strings if media_node.is_server_room_id(value)]
        owner = {}
        for namespace in {media_node.normalize_tenant_namespace(value) for value in strings}:
            for room_id in room_ids:
                name = media_node.expected_room_name(namespace, room_id)
                self.assertEqual(owner.setdefault(name, namespace), namespace, name)
        self.assertGreater(len(owner), 1000)

    def test_the_jobs_todays_server_sends_are_accepted(self):
        with permission_server() as (endpoint, received):
            store = self.store()
            session = self.paired(store, A_URL, "node-a", endpoint=endpoint)
            room = (A_NS, A_ROOM_ID, A_ROOM, "node-a")
            with mock.patch.object(media_node, "http_json", return_value={}):
                for payload in (
                    self.server_activate(*room),
                    self.server_mint(*room),
                    self.server_mint(*room, grants=LISTEN_ONLY),
                    self.server_permission(*room),
                    self.server_permission(*room, grants=DENY_ALL),
                ):
                    with self.subTest(operation=payload["operation"], grants=payload.get("grants")):
                        success, _result, error = self.report_of(session, payload)
                        self.assertTrue(success, error)
            # Only the two grant changes reach LiveKit; the node signs tokens itself.
            self.assertEqual(len(received), 2)
            self.assertEqual(store.get(A_URL)["tenantNamespace"], A_NS)

    def test_a_legacy_room_with_empty_tenant_fields_behaves_as_before(self):
        """A stored room from before the tenant fields existed carries two empty ones."""
        with permission_server() as (endpoint, received):
            store = self.store()
            session = self.paired(store, A_URL, "node-a", endpoint=endpoint)
            legacy = ("", A_ROOM_ID, "", "node-a")
            with mock.patch.object(media_node, "http_json", return_value={}) as posted:
                success, result, error = self.report_of(session, self.server_activate(*legacy))
            self.assertTrue(success, error)
            self.assertEqual(result["externalRoomName"], A_ROOM_ID)
            posted.assert_called_once()
            self.assertEqual(posted.call_args.args[:2],
                             ("POST", f"{A_URL}/api/media/rooms/{A_ROOM_ID}/active"))
            for payload in (self.server_mint(*legacy), self.server_permission(*legacy)):
                with self.subTest(operation=payload["operation"]):
                    success, _result, error = self.report_of(session, payload)
                    self.assertFalse(success)
                    self.assertEqual(error, "media_relay job missing tenantNamespace")
            self.assertNotIn("tenantNamespace", store.get(A_URL))
            self.assertEqual(received, [])

    def test_activate_room_refuses_another_communitys_room(self):
        store = self.store()
        session = self.paired(store, A_URL, "node-a")
        session.mint_token(self.server_mint(A_NS, A_ROOM_ID, A_ROOM, "node-a"))
        with mock.patch.object(media_node, "http_json", return_value={}) as posted:
            with self.assertRaises(media_node.ControllerError) as refused:
                session.activate_room(self.server_activate(A_NS, A_ROOM_ID, B_ROOM, "node-a"))
        posted.assert_not_called()
        self.assertNotIn(B_ROOM, str(refused.exception))

    def test_refusals_never_name_a_room_or_a_community(self):
        absent = object()
        with permission_server() as (endpoint, received):
            store = self.store()
            session = self.paired(store, A_URL, "node-a", endpoint=endpoint)
            for build, run in ((self.server_mint, session.mint_token),
                               (self.server_permission, session.update_participant_permissions)):
                for field, values in (
                    ("tenantNamespace", (absent, None, 5, [], True, "")),
                    ("roomId", (absent, None, 1, [], "", A_UUID)),
                    ("externalRoomName", (absent, None, B_ROOM)),
                ):
                    for value in values:
                        payload = build(A_NS, A_ROOM_ID, A_ROOM, "node-a")
                        if value is absent:
                            del payload[field]
                        else:
                            payload[field] = value
                        with self.subTest(operation=payload["operation"], field=field,
                                          value="absent" if value is absent else value):
                            # Called directly: handle_job would hide a TypeError.
                            with self.assertRaises(media_node.ControllerError) as refused:
                                run(payload)
                            for secret in (A_ROOM, B_ROOM, A_ROOM_ID, A_UUID, B_ROOM_ID,
                                           A_HEX, B_HEX):
                                self.assertNotIn(secret, str(refused.exception))
            self.assertNotIn("tenantNamespace", store.get(A_URL))
            self.assertEqual(received, [])

    def test_an_emptied_binding_is_unbound_after_a_restart(self):
        # None already worked; a number or a list is no community either.
        for emptied in ("", 0, False, [], None, 5, ["tenant"]):
            with self.subTest(emptied=emptied):
                store = self.store()
                self.paired(store, A_URL, "node-a").mint_token(
                    self.server_mint(A_NS, A_ROOM_ID, A_ROOM, "node-a"))
                self.write_saved_community(store.path, A_URL, emptied)
                restarted = media_node.PairingStore(store.path)
                self.session(restarted, A_URL).mint_token(
                    self.server_mint(B_NS, B_ROOM_ID, B_ROOM, "node-a"))
                reopened = media_node.PairingStore(store.path)
                self.assertEqual(reopened.get(A_URL)["tenantNamespace"], B_NS)

    def test_an_edit_while_the_node_runs_changes_nothing(self):
        store = self.store()
        session = self.paired(store, A_URL, "node-a")
        session.mint_token(self.server_mint(A_NS, A_ROOM_ID, A_ROOM, "node-a"))
        self.write_saved_community(store.path, A_URL, "")
        with self.assertRaises(media_node.ControllerError):
            session.mint_token(self.server_mint(B_NS, B_ROOM_ID, B_ROOM, "node-a"))
        session.mint_token(self.server_mint(A_NS, A_ROOM_ID, A_ROOM, "node-a"))

    def test_a_saved_binding_is_honoured_after_a_restart(self):
        store = self.store()
        self.paired(store, A_URL, "node-a").mint_token(
            self.server_mint(A_NS, A_ROOM_ID, A_ROOM, "node-a"))

        # As main() does it: read the file, find the saved pairing, serve it.
        restarted = media_node.PairingStore(store.path)
        with mock.patch.object(media_node, "http_json") as asked:
            pairing = media_node.pair_authority({"url": A_URL}, self.profile(), restarted)
        asked.assert_not_called()
        session = media_node.AuthoritySession(
            {"name": "Alpha"}, pairing, self.profile(), threading.Event(), restarted)
        with self.assertRaises(media_node.ControllerError):
            session.mint_token(self.server_mint(B_NS, B_ROOM_ID, B_ROOM, "node-a"))
        session.mint_token(self.server_mint(A_NS, A_ROOM_ID, A_ROOM, "node-a"))

    def test_an_older_nodes_pairing_file_binds_on_its_first_job(self):
        """An older node wrote five keys and no community; an entry may be damaged."""
        store = self.store()
        self.paired(store, A_URL, "node-a")
        content = json.loads(store.path.read_text(encoding="utf-8"))
        self.assertNotIn("tenantNamespace", content["pairings"][A_URL])
        content["pairings"]["https://odd.example.test"] = 5
        store.path.write_text(json.dumps(content), encoding="utf-8")
        restarted = media_node.PairingStore(store.path)
        self.session(restarted, A_URL).mint_token(
            self.server_mint(A_NS, A_ROOM_ID, A_ROOM, "node-a"))
        saved = json.loads(store.path.read_text(encoding="utf-8"))["pairings"]
        self.assertEqual(saved[A_URL], dict(content["pairings"][A_URL], tenantNamespace=A_NS))
        self.assertEqual(saved["https://odd.example.test"], 5)

    def test_a_binding_that_cannot_be_saved_names_no_path(self):
        store = self.store()
        session = self.paired(store, A_URL, "node-a")
        own_job = self.server_mint(A_NS, A_ROOM_ID, A_ROOM, "node-a")
        no_space = OSError(28, "No space left on device", str(store.path))
        with mock.patch.object(media_node, "atomic_write_private_json", side_effect=no_space):
            for _ in range(2):
                success, result, error = self.report_of(session, own_job)
                self.assertTrue(success, error)
                self.assertNotIn(str(store.path.parent), json.dumps(result))
            other = self.server_mint(B_NS, B_ROOM_ID, B_ROOM, "node-a")
            success, _result, error = self.report_of(session, other)
            self.assertFalse(success, "a community held in memory only was not kept")
            self.assertNotIn("No space left", error)
            self.assertNotIn(str(store.path.parent), error)
        self.assertEqual(len([line for line in self.lines if "could not save" in line]), 1)
        self.assertFalse([line for line in self.lines if "is saved in" in line])
        self.assertNotIn(A_NS, store.path.read_text(encoding="utf-8"))

        success, _result, error = self.report_of(session, own_job)
        self.assertTrue(success, error)
        self.assertEqual(
            media_node.PairingStore(store.path).get(A_URL)["tenantNamespace"], A_NS)
        self.assertEqual(len([line for line in self.lines if "is saved in" in line]), 1)
        for line in self.lines:
            self.assertNotIn(str(store.path.parent), line)
            self.assertNotIn(A_HEX, line)

    def test_a_refused_removal_job_says_why_in_the_log(self):
        store = self.store()
        session = self.paired(store, A_URL, "node-a")
        payload = {"operation": "remove_participants", "assignedNodeId": "node-a",
                   "cutoffAt": 1_000, "accountPrefixes": ["user:7:"],
                   "rooms": [{"tenantNamespace": A_NS, "roomId": A_ROOM_ID,
                              "externalRoomName": B_ROOM}]}
        session._removal_jobs.put(("job-1", payload))
        with mock.patch.object(session, "report_job",
                               side_effect=lambda *_a, **_k: session.stop.set()) as report:
            session.removal_worker()
        report.assert_called_once()
        self.assertFalse(report.call_args.args[1])
        refused = [line for line in self.lines if "removal job refused" in line]
        self.assertEqual(len(refused), 1, self.lines)
        for secret in (A_ROOM, B_ROOM, A_HEX, B_HEX):
            self.assertNotIn(secret, refused[0])

    def run_main(self, *arguments):
        with mock.patch.object(sys, "argv", ["wabi-media-node.py", *map(str, arguments)]):
            return media_node.main()

    def test_clear_community_forgets_only_that_pairings_community(self):
        store = self.store()
        self.paired(store, A_URL, "node-a").mint_token(
            self.server_mint(A_NS, A_ROOM_ID, A_ROOM, "node-a"))
        self.paired(store, B_URL, "node-b", name="Beta").mint_token(
            self.server_mint(B_NS, B_ROOM_ID, B_ROOM, "node-b"))
        expected = json.loads(store.path.read_text(encoding="utf-8"))
        del expected["pairings"][A_URL]["tenantNamespace"]

        self.assertEqual(self.run_main("--state-dir", store.path.parent,
                                       "--clear-community", f"{A_URL}/"), 0)
        self.assertEqual(json.loads(store.path.read_text(encoding="utf-8")), expected)
        if os.name == "posix":
            self.assertEqual(store.path.stat().st_mode & 0o777, 0o600)
        for line in self.lines:
            for secret in (A_HEX, B_HEX, "secret-of-node-a", "secret-of-node-b"):
                self.assertNotIn(secret, line)

        restarted = media_node.PairingStore(store.path)
        self.session(restarted, A_URL).mint_token(self.server_mint(
            "tenant-new", A_ROOM_ID, f"wabi-tenant-new-{A_ROOM_ID}", "node-a"))
        saved = media_node.PairingStore(store.path)
        self.assertEqual(saved.get(A_URL)["tenantNamespace"], "tenant-new")
        self.assertEqual(saved.get(B_URL)["tenantNamespace"], B_NS)

    def test_clear_community_refuses_what_it_cannot_do(self):
        store = self.store()
        self.paired(store, A_URL, "node-a").mint_token(
            self.server_mint(A_NS, A_ROOM_ID, A_ROOM, "node-a"))
        self.paired(store, B_URL, "node-b", name="Beta")
        folder, before = store.path.parent, store.path.read_bytes()

        def clear(url, state_dir=folder):
            return self.run_main("--state-dir", state_dir, "--clear-community", url)

        self.assertEqual(clear("https://unknown.example.test"), 2)
        self.assertEqual(clear("a.example.test"), 2)
        # An empty value (an unset shell variable) must not start the node.
        self.assertEqual(clear(""), 2)
        self.assertIn("Authority URL must use", self.lines[-1])
        self.assertEqual(store.path.read_bytes(), before)

        self.assertEqual(clear(B_URL), 0)
        self.assertIn("nothing to clear", self.lines[-1])
        self.assertEqual(store.path.read_bytes(), before)

        with mock.patch.object(media_node, "atomic_write_private_json",
                               side_effect=OSError(28, "No space left on device")):
            self.assertEqual(clear(A_URL), 1)
        self.assertIn("nothing was changed", self.lines[-1])
        self.assertEqual(store.path.read_bytes(), before)

        missing = folder / "missing"
        self.assertEqual(clear(A_URL, missing), 2)
        self.assertFalse(missing.exists())

        for damaged in (b"{", b"[]", b"\xff\xfe{"):
            with self.subTest(damaged=damaged):
                store.path.write_bytes(damaged)
                self.assertEqual(clear(A_URL), 2)
                self.assertEqual(store.path.read_bytes(), damaged)

    def test_clear_community_keeps_the_files_owner(self):
        """A run as root must not leave a file the node's own user cannot read."""
        store = self.store()
        self.paired(store, A_URL, "node-a").mint_token(
            self.server_mint(A_NS, A_ROOM_ID, A_ROOM, "node-a"))
        with mock.patch.object(media_node.os, "chown", create=True) as chown:
            media_node.keep_owner(store.path, store.path.stat())
            chown.assert_not_called()
            media_node.keep_owner(store.path, SimpleNamespace(st_uid=12345, st_gid=12346))
            chown.assert_called_once_with(store.path, 12345, 12346)

        with mock.patch.object(media_node, "keep_owner") as kept:
            before = store.path.stat()
            self.assertEqual(media_node.clear_community(store.path, A_URL), 0)
        kept.assert_called_once()
        self.assertEqual((kept.call_args.args[1].st_uid, kept.call_args.args[1].st_ino),
                         (before.st_uid, before.st_ino), "the owner was read after the write")

        self.write_saved_community(store.path, A_URL, A_NS)
        with mock.patch.object(media_node, "keep_owner", side_effect=PermissionError(1, "no")):
            self.assertEqual(media_node.clear_community(store.path, A_URL), 1)
        self.assertIn("owner", self.lines[-1])
        self.assertNotIn("tenantNamespace", media_node.PairingStore(store.path).get(A_URL))

    def test_a_forgotten_pairing_can_be_made_again_with_a_new_token(self):
        """The Wabi server was reset, or revoked this node, so the saved secret is
        refused. The other pairing keeps everything it has."""
        store = self.store()
        self.paired(store, A_URL, "node-a").mint_token(
            self.server_mint(A_NS, A_ROOM_ID, A_ROOM, "node-a"))
        self.paired(store, B_URL, "node-b", name="Beta").mint_token(
            self.server_mint(B_NS, B_ROOM_ID, B_ROOM, "node-b"))
        expected = json.loads(store.path.read_text(encoding="utf-8"))
        del expected["pairings"][A_URL]
        folder = store.path.parent

        self.assertEqual(self.run_main("--state-dir", folder, "--forget-pairing", f"{A_URL}/"), 0)
        self.assertIn("new pairing token", self.lines[-1])
        self.assertEqual(json.loads(store.path.read_text(encoding="utf-8")), expected)
        self.assertEqual([file.name for file in folder.iterdir()], ["pairings.json"],
                         "a copy with the node secrets was left behind")
        if os.name == "posix":
            self.assertEqual(store.path.stat().st_mode & 0o777, 0o600)

        restarted = media_node.PairingStore(store.path)
        joined = {"node": {"nodeId": "node-new"}, "nodeSecret": "secret-new", "authorityNodeId": "authority-new"}
        with mock.patch.object(media_node, "http_json", return_value=joined) as request:
            pairing = media_node.pair_authority(
                {"url": A_URL, "pairingToken": "new-token"}, self.profile(), restarted)
        self.assertEqual(request.call_args.args[2]["token"], "new-token")
        self.assertEqual(pairing["nodeSecret"], "secret-new")
        self.session(restarted, A_URL).mint_token(self.server_mint(A_NS, A_ROOM_ID, A_ROOM, "node-new"))
        for line in self.lines:
            for secret in (A_HEX, B_HEX, "secret-", "new-token"):
                self.assertNotIn(secret, line)

    def test_forget_pairing_refuses_what_it_cannot_do(self):
        store = self.store()
        self.paired(store, A_URL, "node-a")
        folder, before = store.path.parent, store.path.read_bytes()

        def forget(url, state_dir=folder):
            return self.run_main("--state-dir", state_dir, "--forget-pairing", url)

        for url in ("https://unknown.example.test", "a.example.test", ""):
            with self.subTest(url=url):
                self.assertEqual(forget(url), 2)
        self.assertEqual(forget(A_URL, folder / "missing"), 2)
        with mock.patch.object(media_node, "atomic_write_private_json", side_effect=OSError(28, "No space left")):
            self.assertEqual(forget(A_URL), 1)
        self.assertIn("nothing was changed", self.lines[-1])
        with self.assertRaises(SystemExit), mock.patch.object(sys, "stderr"):
            self.run_main("--state-dir", folder, "--forget-pairing", A_URL, "--clear-community", A_URL)
        self.assertEqual(store.path.read_bytes(), before)

        with mock.patch.object(media_node, "keep_owner", side_effect=PermissionError(1, "no")) as kept:
            self.assertEqual(media_node.forget_pairing(store.path, A_URL), 1)
        kept.assert_called_once()
        self.assertIn("pairing forgotten, but the owner", self.lines[-1])

    def test_a_pairing_token_that_is_not_used_is_said_once(self):
        """The operator put a new token in, and nothing said that the saved pairing
        was used instead."""
        store = self.store()
        self.paired(store, A_URL, "node-a")
        for token in ("new-token", None):
            del self.lines[:]
            with self.subTest(token=token), mock.patch.object(media_node, "http_json") as request:
                pairing = media_node.pair_authority(
                    {"url": A_URL, "pairingToken": token}, self.profile(), store)
                self.assertEqual(pairing["nodeId"], "node-a")
                request.assert_not_called()
                self.assertEqual(len(self.lines), 1 if token else 0)
        media_node.pair_authority({"url": A_URL, "pairingToken": "new-token"}, self.profile(), store)
        self.assertIn("is not used", self.lines[-1])
        self.assertIn("section 4b", self.lines[-1])
        self.assertNotIn("new-token", self.lines[-1])

    def test_a_refused_pairing_says_how_to_pair_again(self):
        store = self.store()
        session = self.paired(store, A_URL, "node-a")
        for status in (401, 403):
            del self.lines[:]
            with self.subTest(status=status), mock.patch.object(
                    media_node, "http_json", side_effect=media_node.HttpStatusError(status, "request rejected")):
                session.run()
                self.assertIn("pairing rejected/revoked", self.lines[-1])
                self.assertIn("section 4b", self.lines[-1])

    def test_an_unreadable_pairing_file_is_reported_not_a_traceback(self):
        folder = self.store().path.parent
        config = folder / "wabi.media-node.json"
        config.write_text(json.dumps({
            "provider": "livekit", "sfuEndpoint": "wss://calls.example.test",
            "authorities": [{"url": A_URL}]}), encoding="utf-8")
        for damaged in (b"{", b"\xff\xfe{"):
            with self.subTest(damaged=damaged):
                (folder / "pairings.json").write_bytes(damaged)
                with mock.patch.dict(os.environ, {
                    "LIVEKIT_API_KEY": "test-key", "LIVEKIT_API_SECRET": "test-secret"
                }):
                    self.assertEqual(
                        self.run_main("--config", config, "--state-dir", folder), 2)
                self.assertIn("cannot read pairing state", self.lines[-1])

    def test_the_refusal_says_stop_clear_start(self):
        store = self.store()
        label = "A" * 40
        session = self.paired(store, A_URL, "node-a", name=label)
        session.mint_token(self.server_mint(A_NS, A_ROOM_ID, A_ROOM, "node-a"))
        success, _result, error = self.report_of(
            session, self.server_mint(B_NS, B_ROOM_ID, B_ROOM, "node-a"))
        self.assertFalse(success)
        for step in ("stops the node", "--clear-community", "starts it again"):
            self.assertIn(step, error)
        for secret in (A_HEX, B_HEX, A_ROOM_ID, B_ROOM_ID, str(store.path.parent)):
            self.assertNotIn(secret, error)
        self.assertLess(len(error), 500, "handle_job cuts the text at 500 characters")

    def test_a_community_another_pairing_holds_is_refused(self):
        for namespace in (A_NS, A_NS.upper(), f"  {A_NS}  "):
            with self.subTest(namespace=namespace):
                store = self.store()
                self.paired(store, A_URL, "node-a").mint_token(
                    self.server_mint(A_NS, A_ROOM_ID, A_ROOM, "node-a"))
                other = self.paired(store, B_URL, "node-b", name="B" * 40)
                self.lines.clear()
                success, _result, error = self.report_of(
                    other, self.server_mint(namespace, A_ROOM_ID, A_ROOM, "node-b"))
                self.assertFalse(success, "a second pairing took a community that is held")
                for secret in (A_URL, A_HEX, A_ROOM_ID):
                    self.assertNotIn(secret, error.lower())
                self.assertLess(len(error), 500, "handle_job cuts the text at 500 characters")
                # Both addresses: the operator needs them for --clear-community.
                self.assertEqual(
                    len([line for line in self.lines if A_URL in line and B_URL in line]), 1,
                    "the node log does not name both servers")
                self.assertFalse([line for line in self.lines if A_HEX in line.lower()])
                self.assertNotIn("tenantNamespace", store.get(B_URL))
                # The refused pairing stays free for its own community.
                other.mint_token(self.server_mint(B_NS, B_ROOM_ID, B_ROOM, "node-b"))
                saved = media_node.PairingStore(store.path)
                self.assertEqual(saved.get(A_URL)["tenantNamespace"], A_NS)
                self.assertEqual(saved.get(B_URL)["tenantNamespace"], B_NS)

    def test_a_community_held_in_memory_only_is_held_too(self):
        store = self.store()
        first = self.paired(store, A_URL, "node-a")
        second = self.paired(store, B_URL, "node-b", name="Beta")
        with mock.patch.object(media_node, "atomic_write_private_json",
                               side_effect=OSError(28, "No space left on device")):
            first.mint_token(self.server_mint(A_NS, A_ROOM_ID, A_ROOM, "node-a"))
            with self.assertRaises(media_node.ControllerError):
                second.mint_token(self.server_mint(A_NS, A_ROOM_ID, A_ROOM, "node-b"))
        first.mint_token(self.server_mint(A_NS, A_ROOM_ID, A_ROOM, "node-a"))
        self.assertEqual(
            media_node.PairingStore(store.path).get(A_URL)["tenantNamespace"], A_NS)

    def test_two_pairings_binding_at_once_cannot_both_hold_one_community(self):
        store = self.store()
        sessions = [self.paired(store, f"https://s{number}.example.test", f"node-{number}")
                    for number in range(8)]

        class SlowToWrite(dict):
            """Holds the gap between the check and the write open for everyone."""

            def __setitem__(self, url, entry):
                time.sleep(0.05)
                super().__setitem__(url, entry)

        store.data["pairings"] = SlowToWrite(store.data["pairings"])
        together, accepted = threading.Barrier(len(sessions)), []

        def first_job(session):
            together.wait(timeout=10)
            with suppress(media_node.ControllerError):
                session.mint_token(
                    self.server_mint(A_NS, A_ROOM_ID, A_ROOM, session.node_id))
                accepted.append(session.node_id)

        threads = [threading.Thread(target=first_job, args=(session,)) for session in sessions]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=20)
        self.assertEqual(len(accepted), 1, accepted)
        self.assertEqual(store.path.read_text(encoding="utf-8").count(A_NS), 1)

    def test_a_cleared_entry_no_longer_holds_its_community(self):
        """One honest server whose address changed: the old entry is cleared."""
        store = self.store()
        self.paired(store, "https://old.example.test", "node-old").mint_token(
            self.server_mint(A_NS, A_ROOM_ID, A_ROOM, "node-old"))
        job = self.server_mint(A_NS, A_ROOM_ID, A_ROOM, "node-new")
        with self.assertRaises(media_node.ControllerError):
            self.paired(store, "https://new.example.test", "node-new").mint_token(job)

        self.assertEqual(
            media_node.clear_community(store.path, "https://old.example.test"), 0)
        restarted = media_node.PairingStore(store.path)
        self.session(restarted, "https://new.example.test").mint_token(job)
        self.assertEqual(media_node.PairingStore(store.path).get(
            "https://new.example.test")["tenantNamespace"], A_NS)

    def test_the_rightful_server_recovers_when_the_wrong_one_spoke_first(self):
        """The refused server can be the rightful one. The guide's way out works."""
        store = self.store()
        rightful = self.paired(store, A_URL, "node-a")
        self.paired(store, B_URL, "node-b", name="Beta").mint_token(
            self.server_mint(A_NS, A_ROOM_ID, A_ROOM, "node-b"))
        with self.assertRaises(media_node.ControllerError):
            rightful.mint_token(self.server_mint(A_NS, A_ROOM_ID, A_ROOM, "node-a"))
        self.assertTrue([line for line in self.lines if B_URL in line])

        # Stop, take the wrong server out of the config, clear it, start.
        self.assertEqual(media_node.clear_community(store.path, B_URL), 0)
        restarted = media_node.PairingStore(store.path)
        self.lines.clear()
        self.session(restarted, A_URL).mint_token(
            self.server_mint(A_NS, A_ROOM_ID, A_ROOM, "node-a"))
        self.assertTrue([line for line in self.lines if "is saved in pairings.json" in line])

        # Only then may the other one come back, and it cannot take it again.
        returned = self.session(restarted, B_URL, name="Beta")
        with self.assertRaises(media_node.ControllerError):
            returned.mint_token(self.server_mint(A_NS, A_ROOM_ID, A_ROOM, "node-b"))
        returned.mint_token(self.server_mint(B_NS, B_ROOM_ID, B_ROOM, "node-b"))

    def test_a_file_that_already_holds_two_pairings_of_one_community_loads_and_warns(self):
        store = self.store()
        self.paired(store, A_URL, "node-a")
        self.paired(store, B_URL, "node-b", name="Beta")
        self.paired(store, "https://c.example.test", "node-c", name="Gamma")
        content = json.loads(store.path.read_text(encoding="utf-8"))
        content["pairings"][A_URL]["tenantNamespace"] = A_NS
        content["pairings"][B_URL]["tenantNamespace"] = A_NS.upper()
        content["pairings"]["https://odd.example.test"] = 5
        # An emptied value is no community, also not the fallback name "tenant".
        for number in (1, 2):
            content["pairings"][f"https://empty{number}.example.test"] = {"tenantNamespace": ""}
        store.path.write_text(json.dumps(content), encoding="utf-8")

        restarted = media_node.PairingStore(store.path)
        media_node.warn_shared_communities(restarted)
        self.assertEqual(len(self.lines), 1, self.lines)
        self.assertIn(A_URL, self.lines[0])
        self.assertIn(B_URL, self.lines[0])
        self.assertNotIn(A_HEX, self.lines[0].lower())

        self.session(restarted, A_URL).mint_token(
            self.server_mint(A_NS, A_ROOM_ID, A_ROOM, "node-a"))
        self.session(restarted, B_URL).mint_token(
            self.server_mint(A_NS.upper(), A_ROOM_ID, A_ROOM, "node-b"))
        self.session(restarted, "https://c.example.test").mint_token(
            self.server_mint("tenant", B_ROOM_ID, f"wabi-tenant-{B_ROOM_ID}", "node-c"))

    def test_main_warns_about_two_pairings_of_one_community(self):
        store = self.store()
        self.paired(store, A_URL, "node-a")
        self.paired(store, B_URL, "node-b", name="Beta")
        self.write_saved_community(store.path, A_URL, A_NS)
        self.write_saved_community(store.path, B_URL, A_NS)
        folder = store.path.parent
        config = folder / "wabi.media-node.json"
        config.write_text(json.dumps({
            "provider": "livekit", "sfuEndpoint": "wss://calls.example.test",
            "authorities": [{"url": A_URL}, {"url": B_URL}]}), encoding="utf-8")
        served = []
        with mock.patch.dict(os.environ, {
            "LIVEKIT_API_KEY": "test-key", "LIVEKIT_API_SECRET": "test-secret"
        }), mock.patch.object(media_node.signal, "signal"), mock.patch.object(
                media_node.AuthoritySession, "run", lambda session: served.append(session.url)):
            self.run_main("--config", config, "--state-dir", folder)
        self.assertEqual(
            len([line for line in self.lines if "are saved with the same community" in line]), 1)
        self.assertEqual(sorted(served), [A_URL, B_URL], "the warning must stop nobody")


class MediaNodeRemovalTests(unittest.TestCase):
    """s1-node-removes-livekit-participants.

    Nobody can run a real LiveKit server here. These tests use the stand-in
    above, whose shapes were captured from LiveKit's generated RoomService at
    livekit/protocol 17c16cf496fd, the commit livekit-server v1.13.6 pins, with
    its default server options. They pin what the node is asked to do; they
    cannot prove whether a removed client can rejoin with a token LiveKit
    itself handed out, or whether a watch every 10 to 30 seconds is fast enough.
    """

    TAG = "0123456789abcdef"

    def removal_session(self, endpoint, listen_port=0):
        config = {
            "name": "Test Node", "provider": "livekit", "sfuEndpoint": endpoint,
            "region": "test-region", "sharing": "shared",
            "capacity": {"maxRooms": 10, "maxParticipants": 100,
                         "maxParticipantsPerRoom": 50},
            "authorities": [{"url": "https://a.example.test", "pairingToken": "once"}],
        }
        with mock.patch.dict(os.environ, {
            "LIVEKIT_API_KEY": "test-key", "LIVEKIT_API_SECRET": "test-secret"
        }):
            profile = media_node.MediaProfile(config)
        # The saved pairing names the community this node already serves, so a
        # job naming another one is a job it must refuse.
        return media_node.AuthoritySession({}, {
            "authorityUrl": "https://authority.example.test", "nodeId": "node-a",
            "nodeSecret": "node-secret", "authorityNodeId": "authority-a",
            "tenantNamespace": "tenant-a",
        }, profile, threading.Event())

    def room(self, room_id="room-1", tenant="tenant-a"):
        return {"tenantNamespace": tenant, "roomId": room_id,
                "externalRoomName": f"wabi-{tenant}-{room_id}"}

    def removal_payload(self, **overrides):
        room = self.room()
        payload = {"operation": "remove_participants", "assignedNodeId": "node-a",
                   "cutoffAt": 1_000, "rooms": [room], "signInTags": [],
                   "accountPrefixes": [], "everyone": False, "identities": [],
                   "keepSignInTags": []}
        payload.update(overrides)
        return payload

    def removed(self, attempts):
        return sorted(body.get("identity") for path, _headers, body in attempts
                      if path.endswith("RemoveParticipant"))

    def test_account_prefix_sweep_only_removes_whole_accounts_joined_by_the_cutoff(self):
        people = {
            "wabi-tenant-a-room-1": [
                {"identity": "user:42:device:a", "joinedAt": 990},
                {"identity": "user:42:device:b", "joinedAt": 1010},
                {"identity": "user:4:device:c", "joinedAt": 990},
                {"identity": "user:420:device:d", "joinedAt": 990},
            ],
        }
        with permission_server(rooms=["wabi-tenant-a-room-1"], participants=people) as (endpoint, attempts):
            session = self.removal_session(endpoint)
            result = session.remove_livekit_participants(
                self.removal_payload(accountPrefixes=["user:42:"]))
        self.assertEqual(self.removed(attempts), ["user:42:device:a"])
        self.assertEqual(result, {"removed": 1, "notPresent": 0, "roomsChecked": 1})

    def test_sign_in_tag_removes_regardless_of_join_time_but_kept_tags_are_never_removed(self):
        people = {"wabi-tenant-a-room-1": [
            {"identity": f"user:42:signin:{self.TAG}:device:x", "joinedAt": 1010},
            {"identity": f"user:4:signin:{self.TAG}:device:y", "joinedAt": 990},
            {"identity": "user:7:signin:fedcba9876543210:device:z", "joinedAt": 990},
        ]}
        with permission_server(rooms=["wabi-tenant-a-room-1"], participants=people) as (endpoint, attempts):
            self.removal_session(endpoint).remove_livekit_participants(
                self.removal_payload(signInTags=[self.TAG], cutoffAt=2_000))
        self.assertEqual(self.removed(attempts), [
            f"user:42:signin:{self.TAG}:device:x", f"user:4:signin:{self.TAG}:device:y"])
        with permission_server(rooms=["wabi-tenant-a-room-1"], participants=people) as (endpoint, attempts):
            self.removal_session(endpoint).remove_livekit_participants(
                self.removal_payload(signInTags=[self.TAG], cutoffAt=2_000,
                                     keepSignInTags=[self.TAG]))
        self.assertEqual(self.removed(attempts), [], "a kept sign-in tag was removed")

    def test_everyone_with_a_cutoff_removes_only_people_who_joined_by_it(self):
        people = {"wabi-tenant-a-room-1": [
            {"identity": "user:1:device:a", "joinedAt": 1_000},
            {"identity": "user:2:device:b", "joinedAt": 1_001},
        ]}
        with permission_server(rooms=["wabi-tenant-a-room-1"], participants=people) as (endpoint, attempts):
            self.removal_session(endpoint).remove_livekit_participants(
                self.removal_payload(everyone=True))
        self.assertEqual(self.removed(attempts), ["user:1:device:a"])

    def test_a_join_time_missing_lets_only_the_tag_rule_act_after_two_minutes(self):
        """The two-minute window was taken out; this case holds at any age of the job."""
        now = int(time.time())
        people = {"wabi-tenant-a-room-1": [
            {"identity": "user:42:device:a"},
            {"identity": f"user:42:signin:{self.TAG}:device:b"},
        ]}
        old = self.removal_payload(accountPrefixes=["user:42:"], signInTags=[self.TAG],
                                   cutoffAt=now - 121)
        with permission_server(rooms=["wabi-tenant-a-room-1"], participants=people) as (endpoint, attempts):
            self.removal_session(endpoint).remove_livekit_participants(old)
        self.assertEqual(self.removed(attempts), [f"user:42:signin:{self.TAG}:device:b"])

    def test_everyone_leaves_identities_that_are_not_wabi_accounts_alone(self):
        """'everyone' means every Wabi account; a non-account identity is not one."""
        people = {"wabi-tenant-a-room-1": [
            {"identity": "user:1:device:a", "joinedAt": 990},
            {"identity": "recorder:studio", "joinedAt": 990},
        ]}
        with permission_server(rooms=["wabi-tenant-a-room-1"], participants=people) as (endpoint, attempts):
            self.removal_session(endpoint).remove_livekit_participants(
                self.removal_payload(everyone=True))
        self.assertEqual(self.removed(attempts), ["user:1:device:a"])

    def test_a_device_id_that_looks_like_a_tag_is_not_a_sign_in_tag(self):
        """Only ':signin:<tag>:' is rule (ii); other 16-hex segments are not tags."""
        seen = self.TAG
        people = {"wabi-tenant-a-room-1": [
            {"identity": f"user:9:device:{seen}", "joinedAt": 990},
            {"identity": f"user:8:signin:{seen}:device:ok", "joinedAt": 999},
        ]}
        with permission_server(rooms=["wabi-tenant-a-room-1"], participants=people) as (endpoint, attempts):
            self.removal_session(endpoint).remove_livekit_participants(
                self.removal_payload(signInTags=[seen], cutoffAt=2_000))
        self.assertEqual(self.removed(attempts), [f"user:8:signin:{seen}:device:ok"])

    def test_a_room_livekit_does_not_list_is_never_listed_for_participants(self):
        with permission_server(rooms=[], participants={}) as (endpoint, attempts):
            result = self.removal_session(endpoint).remove_livekit_participants(
                self.removal_payload())
        self.assertEqual([path for path, _h, _b in attempts], ["/twirp/livekit.RoomService/ListRooms"])
        self.assertEqual(result, {"removed": 0, "notPresent": 0, "roomsChecked": 0})

    def test_a_missing_room_and_a_gone_participant_are_reported_not_failed(self):
        people = {"wabi-tenant-a-room-1": [{"identity": "user:1:device:a", "joinedAt": 990},
                                           {"identity": "user:2:device:b", "joinedAt": 990}]}
        with permission_server(rooms=["wabi-tenant-a-room-1"], participants=people,
                               not_found=["user:1:device:a"]) as (endpoint, _attempts):
            session = self.removal_session(endpoint)
            with mock.patch.object(session, "report_job") as report:
                session.handle_job({"jobId": "job-1", "kind": "media_relay",
                                    "payload": self.removal_payload(everyone=True)})
            report.assert_called_once_with("job-1", True, result_payload={
                "removed": 1, "notPresent": 1, "roomsChecked": 1})

    def test_a_room_that_is_empty_by_now_is_reported_not_failed(self):
        """LiveKit answers a room it no longer has with an empty list."""
        with permission_server(rooms=["wabi-tenant-a-room-1"], participants={}) as (endpoint, _attempts):
            session = self.removal_session(endpoint)
            with mock.patch.object(session, "report_job") as report:
                session.handle_job({"jobId": "job-1", "kind": "media_relay",
                                    "payload": self.removal_payload(everyone=True)})
            report.assert_called_once_with("job-1", True, result_payload={
                "removed": 0, "notPresent": 0, "roomsChecked": 1})

    def test_a_failing_removal_fails_the_job(self):
        people = {"wabi-tenant-a-room-1": [{"identity": "user:1:device:a", "joinedAt": 990}]}
        with permission_server(rooms=["wabi-tenant-a-room-1"], participants=people,
                               fail_remove=True) as (endpoint, _attempts):
            session = self.removal_session(endpoint)
            with mock.patch.object(session, "report_job") as report:
                with self.assertRaises(media_node.ControllerError):
                    session.handle_job({"jobId": "job-1", "kind": "media_relay",
                                        "payload": self.removal_payload(everyone=True)})
            self.assertFalse(report.call_args.args[1])

    def test_the_admin_token_names_one_room_and_lives_sixty_seconds(self):
        with permission_server(rooms=["wabi-tenant-a-room-1"], participants={}) as (endpoint, attempts):
            self.removal_session(endpoint).remove_livekit_participants(self.removal_payload())
        room_token = attempts[0][1]["Authorization"].removeprefix("Bearer ")
        claims = decode_jwt_payload(room_token)
        self.assertEqual(claims["video"], {"roomList": True})
        self.assertEqual(claims["exp"] - claims["iat"], 60)
        with permission_server(rooms=["wabi-tenant-a-room-1"], participants={}) as (endpoint, attempts):
            profile = self.removal_session(endpoint).profile
            profile.livekit_room_service("ListParticipants",
                {"room": "wabi-tenant-a-room-1"}, "wabi-tenant-a-room-1")
        token = attempts[0][1]["Authorization"].removeprefix("Bearer ")
        self.assertEqual(decode_jwt_payload(token)["video"],
                         {"roomAdmin": True, "room": "wabi-tenant-a-room-1"})

    def test_bad_shapes_are_refused_before_any_request(self):
        bad = [
            {"accountPrefixes": ["user:"]},
            {"accountPrefixes": ["user:4a:"]},
            {"identities": ["someone"]},
            {"identities": ["user:" + "x" * 300]},
            {"rooms": [self.room(room_id=f"room-{n}") for n in range(65)]},
            {"rooms": [self.room(tenant="tenant-b")]},
            {"signInTags": ["not-hex-at-all1"]},
            {"signInTags": [self.TAG] * 9},
            {"everyone": "yes"},
            {"cutoffAt": "soon"},
            {"cutoffAt": True},
            # Milliseconds in a field of seconds: every join time would be before it.
            {"cutoffAt": int(time.time() * 1000)},
            {"cutoffAt": int(time.time()) + 3600},
            {"cutoffAt": 10 ** 400},
            {"unknownKey": 1},
            {"accountPrefixes": ["user:4"]},
            {"accountPrefixes": ["user:\u00b2:"]},
        ]
        with permission_server(rooms=["wabi-tenant-a-room-1"], participants={}) as (endpoint, attempts):
            for change in bad:
                with self.assertRaises(media_node.ControllerError, msg=str(change)[:60]):
                    self.removal_session(endpoint).remove_livekit_participants(
                        self.removal_payload(**change))
            without = self.removal_payload()
            del without["cutoffAt"]
            with self.assertRaises(media_node.ControllerError):
                self.removal_session(endpoint).remove_livekit_participants(without)
        self.assertEqual(attempts, [], "a refused payload reached LiveKit")

    def test_a_slow_removal_never_delays_a_join_token(self):
        """The owner's rule: a slow LiveKit call must not hold up join tokens."""
        config = {
            "name": "Test Node", "provider": "livekit", "sfuEndpoint": "http://127.0.0.1:9",
            "sharing": "shared",
            "authorities": [{"url": "https://a.example.test", "pairingToken": "once"}],
        }
        with mock.patch.dict(os.environ, {
            "LIVEKIT_API_KEY": "test-key", "LIVEKIT_API_SECRET": "test-secret"
        }):
            profile = media_node.MediaProfile(config)
        session = media_node.AuthoritySession({}, {
            "authorityUrl": "https://authority.example.test", "nodeId": "node-a",
            "nodeSecret": "node-secret", "authorityNodeId": "authority-a",
        }, profile, threading.Event())
        session.heartbeat = lambda: None
        session.advertise = lambda: None
        first = self.removal_payload()
        mint = {"operation": "mint_token", "assignedNodeId": "node-a",
                "tenantNamespace": "tenant-a", "roomId": "room-1",
                "externalRoomName": "wabi-tenant-a-room-1", "identity": "user:42",
                "grants": {"canPublish": True, "canSubscribe": True,
                           "canPublishData": True, "canPublishSources": ["camera"]}}
        jobs = [{"jobId": "job-remove", "kind": "media_relay", "payload": first},
                {"jobId": "job-mint", "kind": "media_relay", "payload": mint}]
        claimed = []
        reported = []

        def claim():
            return jobs.pop(0) if jobs else None

        def report(job_id, success, result_payload=None, error_message=None):
            reported.append((job_id, success, time.monotonic()))

        session.claim_job = claim
        session.report_job = report
        slow_started = threading.Event()

        def slow_removal(_payload):
            slow_started.set()
            time.sleep(3)
            return {"removed": 0, "notPresent": 0, "roomsChecked": 0}

        session.remove_livekit_participants = slow_removal
        started = time.monotonic()
        worker = threading.Thread(target=session.run, daemon=True)
        worker.start()
        self.assertTrue(slow_started.wait(5), "the removal job never started")
        deadline = started + 1.0
        while time.monotonic() < deadline and not any(j == "job-mint" for j, _s, _t in reported):
            time.sleep(0.01)
        fresh = [t for job, _s, t in reported if job == "job-mint"]
        self.assertTrue(fresh, "a slow removal held up the join token")
        self.assertLess(fresh[0] - started, 1.0)
        session.stop.set()
        worker.join(timeout=10)
        deadline = time.monotonic() + 8.0
        while time.monotonic() < deadline and not any(job == "job-remove" for job, _s, _t in reported):
            time.sleep(0.05)
        self.assertTrue(any(job == "job-remove" and success for job, success, _t in reported),
                        "the slow removal was never reported successful")

    def test_a_removed_person_is_removed_again_for_one_hour(self):
        people = {"wabi-tenant-a-room-1": [
            {"identity": "user:1:device:a", "joinedAt": 990}]}
        with permission_server(rooms=["wabi-tenant-a-room-1"], participants=people) as (endpoint, attempts):
            session = self.removal_session(endpoint)
            session.remove_livekit_participants(self.removal_payload(everyone=True))
            self.assertEqual(len(self.removed(attempts)), 1)
            with mock.patch.object(media_node.time, "time", return_value=time.time() + 31):
                session.watch_pass()
            self.assertEqual(len(self.removed(attempts)), 2,
                             "someone who came back was left in the room")
            with mock.patch.object(media_node.time, "time", return_value=time.time() + 3601):
                session.watch_pass()
            self.assertEqual(len(self.removed(attempts)), 2,
                             "the watch outlived the longest token the node signs")

class MediaNodeRoomRemovalTests(unittest.TestCase):
    """l1-node-removes-from-one-room.

    Owner's answer L1 (a): a voice kick or a channel ban also takes the person
    out of that one LiveKit room, through the node. These use the same stand-in
    as the s1 tests: its shapes were captured from LiveKit's generated
    RoomService at livekit/protocol 17c16cf496fd, the commit livekit-server
    v1.13.6 pins, and no running LiveKit server was tried.
    """

    def session(self, endpoint):
        config = {"name": "Test Node", "provider": "livekit", "sfuEndpoint": endpoint,
                  "sharing": "shared",
                  "authorities": [{"url": "https://a.example.test", "pairingToken": "once"}]}
        with mock.patch.dict(os.environ, {
            "LIVEKIT_API_KEY": "test-key", "LIVEKIT_API_SECRET": "test-secret"}):
            profile = media_node.MediaProfile(config)
        return media_node.AuthoritySession({}, {
            "authorityUrl": "https://authority.example.test", "nodeId": "node-a",
            "nodeSecret": "node-secret", "authorityNodeId": "authority-a",
            "tenantNamespace": "tenant-a",
        }, profile, threading.Event())

    A = "wabi-tenant-a-room-1"
    B = "wabi-tenant-a-room-2"

    def room(self, name=None):
        name = name or self.A
        tenant, _dash, room_id = name.removeprefix("wabi-").rpartition("-room-")
        return {"tenantNamespace": "tenant-a", "roomId": f"room-{room_id}",
                "externalRoomName": name}

    def job(self, **overrides):
        payload = {"operation": "remove_room_participants", "assignedNodeId": "node-a",
                   "mode": "kick", "cutoffAtMs": 1_000_000, "rooms": [self.room()],
                   "accountPrefix": "user:42:", "identities": []}
        payload.update(overrides)
        return payload

    def removed(self, attempts):
        return [body.get("identity") for path, _h, body in attempts
                if path.endswith("RemoveParticipant")]

    def listed(self, attempts):
        return [body.get("room") for path, _h, body in attempts if path.endswith("ListParticipants")]

    PEOPLE = {A: [{"identity": "user:42:device:a", "joinedAt": 990},
                  {"identity": "user:42:device:b", "joinedAt": 1005},
                  {"identity": "user:420:device:c", "joinedAt": 990},
                  {"identity": "user:4:device:d", "joinedAt": 990}],
              "wabi-tenant-a-room-2": [{"identity": "user:42:device:e", "joinedAt": 990}]}

    def account_job(self, **overrides):
        """The sign-out and server-ban job for the same account and room."""
        payload = {"operation": "remove_participants", "assignedNodeId": "node-a",
                   "cutoffAt": 1_000, "rooms": [self.room()], "signInTags": [],
                   "accountPrefixes": ["user:42:"], "everyone": False, "identities": [],
                   "keepSignInTags": []}
        payload.update(overrides)
        return payload

    def log_lines(self):
        """Collect the node's log lines for the rest of this test."""
        lines = []
        capture = mock.patch.object(media_node, "log", lines.append)
        capture.start()
        self.addCleanup(capture.stop)
        return lines

    def test_many_ended_sign_ins_do_not_end_the_watch_on_a_banned_account(self):
        """Anybody can sign in and out a thousand times while a friend is banned."""
        device, now = "user:42:signin:00000000000000aa:device:a", int(time.time())
        with mock.patch.object(media_node.time, "time", return_value=now) as clock:
            people = {self.A: [{"identity": device, "joinedAt": now - 100}]}
            with permission_server(rooms=[self.A], participants=people) as (endpoint, attempts):
                session = self.session(endpoint)
                clock.return_value = now + 1000
                session.remove_livekit_participants(self.account_job(
                    cutoffAt=now + 1000, identities=["user:42", device]))
                people[self.A] = []
                for number in range(130):
                    clock.return_value = now + 1001 + number
                    session.remove_livekit_participants(self.account_job(
                        cutoffAt=now + 1001 + number, accountPrefixes=[],
                        signInTags=[f"{number * 8 + one + 4096:016x}" for one in range(8)]))
                people[self.A] = [{"identity": device, "joinedAt": now + 1300}]
                clock.return_value = now + 1300
                session.watch_pass()
                self.assertEqual(self.removed(attempts), [device, device])

    def test_an_unreadable_join_time_removes_nobody_by_account_and_is_counted(self):
        """The node never removes on a guess, also seconds after the cut-off.

        The session was started just now, so it cannot know who was let in
        before that: only LiveKit's join time can place somebody at the cut-off.
        """
        cutoff = int(time.time()) - 10
        jobs = {
            "sign-out": lambda session: session.remove_livekit_participants(
                self.account_job(cutoffAt=cutoff)),
            "kick": lambda session: session.remove_room_participants(
                self.job(cutoffAtMs=cutoff * 1000)),
            "ban": lambda session: session.remove_room_participants(
                self.job(mode="ban", cutoffAtMs=cutoff * 1000)),
        }
        times = {"zero": {"joined_at": "0", "joined_at_ms": "0"},
                 "a word": {"joined_at": "soon", "joined_at_ms": "soon"},
                 "absent": {"joined_at": None, "joined_at_ms": None}}
        lines = self.log_lines()
        for kind, run in jobs.items():
            for name, given in times.items():
                people = {self.A: [dict(given, identity="user:42:device:a")]}
                with self.subTest(job=kind, join_time=name), \
                        permission_server(rooms=[self.A], participants=people) as (endpoint, attempts):
                    del lines[:]
                    result = run(self.session(endpoint))
                    self.assertEqual(len(self.removed(attempts)), 0, "removed on a guess")
                    self.assertEqual(result["roomsChecked"], 1)
                    self.assertEqual(
                        len([line for line in lines if "removal pass skipped 1 participants "
                             "with no readable join time" in line]), 1)
                    self.assertFalse([line for line in lines if "user:" in line or self.A in line],
                                     "a log line names a person or a room")

    def test_an_exact_name_needs_no_join_time(self):
        """A name in the job says who is meant, so it acts without a join time."""
        people = {self.A: [{"identity": "user:42:device:a"}, {"identity": "user:42:device:b"}]}
        named = ["user:42:device:a"]
        for kind in ("sign-out", "kick", "ban"):
            with self.subTest(job=kind), \
                    permission_server(rooms=[self.A], participants=people) as (endpoint, attempts):
                session = self.session(endpoint)
                if kind == "sign-out":
                    session.remove_livekit_participants(self.account_job(identities=named))
                else:
                    session.remove_room_participants(self.job(mode=kind, identities=named))
                self.assertEqual(self.removed(attempts), named)

    def test_the_join_time_is_read_in_livekits_own_units(self):
        """joined_at is seconds, joined_at_ms is milliseconds, both as strings."""
        cases = [
            ({"joined_at": "1000", "joined_at_ms": "1000600"}, 1_000_600),
            ({"joined_at": "1000", "joined_at_ms": "0"}, 1_000_000),
            ({"joined_at": "1000"}, 1_000_000),
            ({"joined_at": 1000}, 1_000_000),
            # The lowerCamelCase names, if a server is set to send them.
            ({"joinedAt": "1000", "joinedAtMs": "1000600"}, 1_000_600),
            ({"joinedAt": 1000}, 1_000_000),
            ({"joined_at": "0", "joined_at_ms": "0"}, None),
            ({"joined_at": "-5"}, None), ({"joined_at": -5}, None), ({"joined_at": True}, None),
            ({"joined_at": "\u0661\u0662"}, None), ({"joined_at": "9" * 21}, None),
            ({"joined_at": 1000.5}, None), ({"joined_at": None}, None), ({"joined_at": ""}, None),
            ({}, None),
        ]
        for person, expected in cases:
            with self.subTest(person=person):
                self.assertEqual(media_node._joined_at_ms(person), expected)

    def test_the_cut_off_is_compared_to_the_millisecond_for_a_kick_and_the_second_for_a_sign_out(self):
        people = {self.A: [
            {"identity": "user:42:device:at", "joined_at": "1000", "joined_at_ms": "1000500"},
            {"identity": "user:42:device:after", "joined_at": "1000", "joined_at_ms": "1000501"},
            {"identity": "user:42:device:next", "joined_at": "1001", "joined_at_ms": "1001000"}]}
        for mode in ("kick", "ban"):
            with self.subTest(job=mode), \
                    permission_server(rooms=[self.A], participants=people) as (endpoint, attempts):
                self.session(endpoint).remove_room_participants(
                    self.job(mode=mode, cutoffAtMs=1_000_500))
                self.assertEqual(self.removed(attempts), ["user:42:device:at"])
        with permission_server(rooms=[self.A], participants=people) as (endpoint, attempts):
            self.session(endpoint).remove_livekit_participants(self.account_job(cutoffAt=1_000))
        self.assertEqual(self.removed(attempts), ["user:42:device:at", "user:42:device:after"])

    # LiveKit's own answers for a method it does not have and for somebody gone.
    BAD_ROUTE = (404, json.dumps({
        "code": "bad_route", "msg": "no handler for path",
        "meta": {"twirp_invalid_route": "POST /elsewhere"}}).encode())
    NOT_FOUND = (404, json.dumps({
        "code": "not_found", "msg": "twirp error unknown: participant does not exist"}).encode())

    def run_job(self, session, kind, **overrides):
        """Run one sign-out, kick or ban of the account, straight through."""
        if kind == "sign-out":
            return session.remove_livekit_participants(self.account_job(**overrides))
        return session.remove_room_participants(self.job(mode=kind, **overrides))

    def test_an_answer_livekit_never_sends_fails_the_job(self):
        """A list the node cannot read must not be reported as an empty room."""
        people = {self.A: [{"identity": "user:42:device:a", "joinedAt": 990}]}
        cases = {"an empty object": (200, b"{}"), "a null list": (200, b'{"participants":null}'),
                 "an object for a list": (200, b'{"participants":{}}'),
                 "an unknown method": self.BAD_ROUTE, "a path LiveKit does not serve": None,
                 "a server fault": (500, b'{"code":"internal","msg":"elsewhere"}')}
        for kind in ("sign-out", "kick", "ban"):
            for name, answer in cases.items():
                answers = {"ListParticipants": answer} if answer else None
                with self.subTest(job=kind, answer=name), permission_server(
                        rooms=[self.A], participants=people, answers=answers) as (endpoint, attempts):
                    session = self.session(endpoint if answer else endpoint + "/livekit")
                    with self.assertRaises(media_node.ControllerError) as refused:
                        self.run_job(session, kind)
                    self.assertEqual(len(self.removed(attempts)), 0)
                    text = str(refused.exception)
                    self.assertIn("LiveKit ListParticipants", text)
                    if answer is None or answer[0] != 200:
                        self.assertIn(f"(HTTP {answer[0] if answer else 404})", text)
                    for part in ("elsewhere", "no handler", "page not found", self.A, "user:"):
                        self.assertNotIn(part, text, "the error carries LiveKit's body or a name")

    def test_only_not_found_counts_as_already_gone(self):
        people = {self.A: [{"identity": "user:42:device:a", "joinedAt": 990}]}
        for kind in ("sign-out", "kick", "ban"):
            with self.subTest(job=kind, answer="not_found"), permission_server(
                    rooms=[self.A], participants=people,
                    answers={"RemoveParticipant": self.NOT_FOUND}) as (endpoint, _attempts):
                result = self.run_job(self.session(endpoint), kind)
                self.assertEqual((result["removed"], result["notPresent"]), (0, 1))
            for name, answer in {"an unknown method": self.BAD_ROUTE,
                                 "plain text": (404, b"404 page not found\n"),
                                 "nothing": (404, b""), "a list": (404, b'["not_found"]'),
                                 "a word": (404, b'"not_found"'),
                                 "a server fault": (500, self.NOT_FOUND[1])}.items():
                with self.subTest(job=kind, answer=name), permission_server(
                        rooms=[self.A], participants=people,
                        answers={"RemoveParticipant": answer}) as (endpoint, _attempts):
                    with self.assertRaises(media_node.ControllerError):
                        self.run_job(self.session(endpoint), kind)

    def test_a_room_that_livekit_says_is_gone_holds_nobody(self):
        """RoomManager answers not_found for a room that closed after ListRooms,
        when LiveKit is set to ask the room's own node (livekit/livekit v1.13.6
        pkg/service/roommanager.go, ListParticipants)."""
        gone = {"ListParticipants": (404, json.dumps({
            "code": "not_found", "msg": "requested room does not exist"}).encode())}
        for kind in ("sign-out", "kick", "ban"):
            with self.subTest(job=kind), \
                    permission_server(rooms=[self.A], answers=gone) as (endpoint, attempts):
                result = self.run_job(self.session(endpoint), kind)
                self.assertEqual((result["removed"], result["roomsChecked"]), (0, 1))

    def test_a_broken_room_list_still_checks_every_named_room(self):
        people = {self.A: [{"identity": "user:42:device:a", "joinedAt": 990}]}
        for name, answer in {"a server fault": (500, b"{}"), "not HTTP": (None, b"not http\r\n\r\n"),
                             "an unknown method": self.BAD_ROUTE}.items():
            for kind in ("sign-out", "kick", "ban"):
                with self.subTest(job=kind, answer=name), permission_server(
                        rooms=[self.A], participants=people,
                        answers={"ListRooms": answer}) as (endpoint, attempts):
                    result = self.run_job(self.session(endpoint), kind)
                    self.assertEqual((result["removed"], result["roomsChecked"]), (1, 1))

    def test_one_broken_room_does_not_stop_the_watch_pass(self):
        """The room that answers badly is logged and the next one is still checked."""
        people = {room: [{"identity": "user:42:device:a", "joinedAt": 990}] for room in (self.A, self.B)}
        broken = {}
        answers = {"ListParticipants": lambda body: broken.get(body["room"])}
        lines = self.log_lines()
        for name, answer in {"not HTTP": (None, b"not http\r\n\r\n"), "an empty object": (200, b"{}"),
                             "an unknown method": self.BAD_ROUTE}.items():
            for kind in ("sign-out", "kick", "ban"):
                broken.clear()
                with self.subTest(job=kind, answer=name), permission_server(
                        rooms=[self.A, self.B], participants=people,
                        answers=answers) as (endpoint, attempts):
                    session = self.session(endpoint)
                    self.run_job(session, kind, rooms=[self.room(self.A), self.room(self.B)])
                    before = len(attempts)
                    broken[self.A] = answer
                    del lines[:]
                    session.watch_pass()
                    self.assertEqual([body["room"] for path, _h, body in attempts[before:]
                                      if path.endswith("RemoveParticipant")], [self.B])
                    self.assertEqual(len([line for line in lines if "watch could not list a room" in line]), 1)

    DEVICE = "user:42:device:a"
    # Identities of accounts whose number only looks like 42.
    OTHERS = ("user:4:device:x", "user:420:device:y", "user:42x:device:z", "recorder:user:42:",
              "guest:42:device:w")

    @contextmanager
    def clock(self, at):
        """The node's clock, moved by hand through .at (unix seconds)."""
        now = SimpleNamespace(at=at)
        with mock.patch.object(media_node.time, "time", lambda: now.at):
            yield now

    def joined(self, *identities, at):
        return [{"identity": identity, "joinedAt": int(at)} for identity in identities]

    def token(self, identity, admitted_at_ms=None):
        """A join-token job as a Wabi server sends it; today's sends no admittedAtMs."""
        payload = {"operation": "mint_token", "assignedNodeId": "node-a",
                   "tenantNamespace": "tenant-a", "roomId": "room-1",
                   "externalRoomName": self.A, "identity": identity, "grants": ALL_GRANTS}
        if admitted_at_ms is not None:
            payload["admittedAtMs"] = admitted_at_ms
        return payload

    def test_a_device_that_was_away_is_removed_when_it_comes_back_without_wabi(self):
        """L1: a device that comes back on its own, with a token it still holds,
        is removed again. It was in no list, so only the account can say so."""
        for mode in ("kick", "ban"):
            people = {self.A: []}
            with self.subTest(job=mode), self.clock(1_000_000) as now, \
                    permission_server(rooms=[self.A], participants=people) as (endpoint, attempts):
                session = self.session(endpoint)
                now.at = cutoff = 1_000_600
                result = session.remove_room_participants(self.job(mode=mode, cutoffAtMs=cutoff * 1000))
                self.assertEqual((result["removed"], result["roomsChecked"]), (0, 1))
                people[self.A] = self.joined(self.DEVICE, "user:42", *self.OTHERS, at=cutoff + 10)
                now.at = cutoff + 31
                session.watch_pass()
                self.assertEqual(self.removed(attempts), [self.DEVICE, "user:42"])

    def test_a_named_device_is_removed_when_it_joins_after_the_job(self):
        """The job names a token that was not used yet. The session has only just
        started, so nothing but the name can be used."""
        for mode in ("kick", "ban"):
            for name, rooms in (("live", [self.A]), ("not listed", [])):
                people = {self.A: []}
                with self.subTest(job=mode, room=name), self.clock(1_000_000) as now, \
                        permission_server(rooms=rooms, participants=people) as (endpoint, attempts):
                    session = self.session(endpoint)
                    session.remove_room_participants(self.job(
                        mode=mode, cutoffAtMs=now.at * 1000, identities=[self.DEVICE]))
                    rooms[:] = [self.A]
                    people[self.A] = self.joined(self.DEVICE, "user:42:device:b", *self.OTHERS,
                                                 at=now.at + 10)
                    now.at += 31
                    session.watch_pass()
                    self.assertEqual(self.removed(attempts), [self.DEVICE])

    def test_wabi_letting_a_device_in_during_a_kick_is_respected(self):
        """The token is signed on the main loop while the removal is under way."""
        cutoff = 1_000_600
        people = {self.A: self.joined(self.DEVICE, at=cutoff - 100)}
        held = {}

        def admit(_body):
            held["session"].mint_token(self.token(self.DEVICE, cutoff * 1000 + 2_000))

        with self.clock(1_000_000) as now, permission_server(
                rooms=[self.A], participants=people,
                answers={"RemoveParticipant": admit}) as (endpoint, attempts):
            session = held["session"] = self.session(endpoint)
            now.at = cutoff + 1
            session.remove_room_participants(self.job(cutoffAtMs=cutoff * 1000))
            people[self.A] = self.joined(self.DEVICE, at=cutoff + 3)
            now.at = cutoff + 31
            session.watch_pass()
        self.assertEqual(len(self.removed(attempts)), 1, "the re-admitted device was removed again")

    def test_only_a_newer_admission_ends_a_kick_for_that_device(self):
        """A returning device is removed for an hour unless Wabi let it in after
        the kick. Another device of the account is still removed."""
        cutoff = 1_000_600
        other = "user:42:device:b"
        cases = {"none": (None, True), "newer": (cutoff * 1000 + 1_000, False),
                 "older": (cutoff * 1000 - 1, True), "the same": (cutoff * 1000, True)}
        for name, (admitted, removed_again) in cases.items():
            people = {self.A: self.joined(self.DEVICE, other, at=cutoff - 100)}
            with self.subTest(admission=name), self.clock(1_000_000) as now, \
                    permission_server(rooms=[self.A], participants=people) as (endpoint, attempts):
                session = self.session(endpoint)
                now.at = cutoff + 1
                session.remove_room_participants(self.job(cutoffAtMs=cutoff * 1000))
                self.assertEqual(self.removed(attempts), [self.DEVICE, other])
                if admitted is not None:
                    session.mint_token(self.token(self.DEVICE, admitted))
                for later in (31, 1800, 3500):
                    del attempts[:]
                    people[self.A] = self.joined(self.DEVICE, other, *self.OTHERS, at=cutoff + later - 9)
                    now.at = cutoff + later
                    session.watch_pass()
                    self.assertEqual(self.removed(attempts),
                                     [self.DEVICE, other] if removed_again else [other])
                now.at = cutoff + 3602
                del attempts[:]
                session.watch_pass()
                self.assertEqual(attempts, [], "a kick lasts at most one hour")

    def test_a_watch_ends_on_time_also_when_livekit_answers_late(self):
        cutoff = 1_000_600
        for mode in ("kick", "ban"):
            people = {self.A: []}
            with self.subTest(job=mode), self.clock(1_000_000) as now, permission_server(
                    rooms=[self.A], participants=people, answers={
                        "ListParticipants": lambda _body: setattr(now, "at", now.at + 5)}
                    ) as (endpoint, attempts):
                session = self.session(endpoint)
                now.at = started = cutoff + 1
                session.remove_room_participants(self.job(mode=mode, cutoffAtMs=cutoff * 1000))
                people[self.A] = self.joined(self.DEVICE, at=cutoff + 3000)
                now.at = started + 3598
                session.watch_pass()
                self.assertEqual(self.removed(attempts), [])
                now.at = started + 3590
                session.watch_pass()
                self.assertEqual(self.removed(attempts), [self.DEVICE])

    @mock.patch.object(media_node, "MARKS_MAX_PER_ROOM", media_node.WATCH_MAX_PER_ROOM)
    def test_an_admission_ends_the_kick_for_good_also_when_it_is_forgotten(self):
        """The node keeps 1024 admissions a room in this test. A device whose own is forgotten
        must not be removed again by its name, whichever came first."""
        cutoff = 1_000_600
        for first in ("the kick", "the admission"):
            people = {self.A: self.joined(self.DEVICE, at=cutoff - 100)}
            with self.subTest(first=first), self.clock(1_000_000) as now, \
                    permission_server(rooms=[self.A], participants=people) as (endpoint, attempts):
                session = self.session(endpoint)
                now.at = cutoff + 5
                kick = self.job(cutoffAtMs=cutoff * 1000, identities=[self.DEVICE])
                admission = self.token(self.DEVICE, cutoff * 1000 + 4_000)
                if first == "the kick":
                    session.remove_room_participants(kick)
                    session.mint_token(admission)
                else:
                    session.mint_token(admission)
                    session.remove_room_participants(kick)
                for number in range(media_node.WATCH_MAX_PER_ROOM):
                    session.note_admitted(self.token(f"user:7:device:{number}", cutoff * 1000 + 5_000))
                people[self.A] = self.joined(self.DEVICE, at=cutoff + 6)
                del attempts[:]
                now.at = cutoff + 31
                session.watch_pass()
                self.assertEqual(self.removed(attempts), [])

    def test_what_wabi_says_between_the_decision_and_the_removal_is_not_undone(self):
        """The main loop runs beside the worker: a token or a release that comes
        right after the decision still ends the watch for that name."""
        cutoff = 1_000_600
        for mode in ("kick", "ban"):
            people = {self.A: self.joined(self.DEVICE, at=cutoff - 100)}
            with self.subTest(job=mode), self.clock(1_000_000) as now, \
                    permission_server(rooms=[self.A], participants=people) as (endpoint, _attempts):
                session = self.session(endpoint)
                now.at = cutoff + 1
                decide = session._verdict

                def decide_then_hear_from_wabi(*arguments):
                    verdict = decide(*arguments)
                    if mode == "kick":
                        session.mint_token(self.token(self.DEVICE, cutoff * 1000 + 500))
                    else:
                        session.remove_room_participants(
                            self.job(mode="release", cutoffAtMs=cutoff * 1000 + 500))
                    return verdict

                session._verdict = decide_then_hear_from_wabi
                session.remove_room_participants(self.job(
                    mode=mode, cutoffAtMs=cutoff * 1000, identities=[self.DEVICE]))
                watch = session._kick_watch if mode == "kick" else session._ban_watch
                with session._room_lock:
                    self.assertNotIn(self.DEVICE, watch.get(self.A, {}))

    def test_a_device_that_was_due_once_is_known_by_its_name(self):
        """After the first removal the account rule may need a join time again,
        because the node missed something. The device is still kept out by its
        name, also when LiveKit failed to remove it the first time."""
        cutoff = 1_000_600
        for mode in ("kick", "ban"):
            for name, fails in (("removed", False), ("LiveKit failed", True)):
                people = {self.A: self.joined(self.DEVICE, at=cutoff + 5)}
                answers = {"RemoveParticipant": lambda _body: (500, b"{}") if fails else None}
                with self.subTest(job=mode, first=name), self.clock(1_000_000) as now, permission_server(
                        rooms=[self.A], participants=people, answers=answers) as (endpoint, attempts):
                    session = self.session(endpoint)
                    now.at = cutoff + 6
                    with suppress(media_node.ControllerError):
                        session.remove_room_participants(self.job(mode=mode, cutoffAtMs=cutoff * 1000))
                    session._missed_something(mode)
                    fails = False
                    del attempts[:]
                    now.at = cutoff + 31
                    session.watch_pass()
                    self.assertEqual(self.removed(attempts), [self.DEVICE])

    def test_a_very_late_kick_still_spares_a_device_wabi_let_back_in(self):
        """Also with a node clock that is behind: what is remembered about an
        admission must outlast every kick that it can protect the device from."""
        cutoff = 1_010_000
        for behind in (0, 250):
            for late in (3600, 7000, 7200):
                people = {self.A: self.joined(self.DEVICE, at=cutoff + 12)}
                with self.subTest(behind=behind, late=late), self.clock(1_000_000) as now, \
                        permission_server(rooms=[self.A], participants=people) as (endpoint, attempts):
                    session = self.session(endpoint)
                    now.at = cutoff + 10 - behind
                    session.mint_token(self.token(self.DEVICE, (cutoff + 10) * 1000))
                    now.at = cutoff + late - behind
                    session.remove_room_participants(self.job(cutoffAtMs=cutoff * 1000))
                    for later in range(30, 3600, 90):
                        now.at = cutoff + late - behind + later
                        # Other tokens are signed meanwhile, which sweeps old notes.
                        session.mint_token(self.token("user:7:device:q", int(now.at + behind) * 1000))
                        session.watch_pass()
                    self.assertEqual(self.removed(attempts), [])

    def test_a_server_that_sends_no_admission_time_gets_the_join_time_rule(self):
        """Today's server sends no admittedAtMs, so the node cannot tell whether
        Wabi let the device back in; LiveKit's join time decides instead."""
        cutoff = 1_000_600
        for name, admitted in (("missing", None), ("a word", "now"), ("a fraction", cutoff * 1000 + 0.5),
                               ("true", True), ("in seconds", cutoff + 20),
                               ("an hour ahead", (cutoff + 3600) * 1000)):
            people = {self.A: self.joined(self.DEVICE, at=cutoff - 100)}
            with self.subTest(admittedAtMs=name), self.clock(1_000_000) as now, \
                    permission_server(rooms=[self.A], participants=people) as (endpoint, attempts):
                session = self.session(endpoint)
                now.at = cutoff + 20
                session.mint_token(self.token("user:42:device:b", admitted))
                session.remove_room_participants(self.job(cutoffAtMs=cutoff * 1000))
                people[self.A] = self.joined("user:42:device:b", at=cutoff + 25)
                now.at = cutoff + 31
                session.watch_pass()
                self.assertEqual(self.removed(attempts), [self.DEVICE])

    def test_an_admission_time_that_has_not_come_protects_nobody(self):
        """The Wabi server's clock was ahead when it let the device in. Kept as the
        newest admission, that time would beat every kick and sign-out until then,
        and later correct admissions would not repair it."""
        for ahead, believed in ((300, True), (301, False), (86_400, False)):
            for kind in ("kick", "sign-out"):
                for named in ([], [self.DEVICE]):
                    people = {self.A: self.joined(self.DEVICE, at=1_000_610)}
                    with self.subTest(ahead=ahead, job=kind, named=named), self.clock(1_000_000) as now, \
                            permission_server(rooms=[self.A], participants=people) as (endpoint, attempts):
                        session = self.session(endpoint)
                        now.at = 1_000_600
                        session.mint_token(self.token(self.DEVICE, (now.at + ahead) * 1000))
                        now.at = 1_000_660
                        self.run_job(session, kind, identities=named, **self.cut(kind, now.at))
                        self.assertEqual(self.removed(attempts), [] if believed else [self.DEVICE])
                        # It ends no watch either, and a correct admission does.
                        for admitted, stays in ((now.at + ahead, believed), (now.at + 10, True)):
                            session.mint_token(self.token(self.DEVICE, admitted * 1000))
                            now.at += 31
                            self.assertEqual(self.returns(session, now, people, attempts, now.at, self.DEVICE),
                                             [] if stays else [self.DEVICE])

    def test_an_older_kick_that_arrives_late_does_not_weaken_a_newer_one(self):
        """Wabi let the device in between the two kicks, so only the newer one is
        about it. The older job runs last."""
        older, admitted, newer = 1_000_600, 1_000_610, 1_000_620
        people = {self.A: []}
        with self.clock(1_000_000) as now, \
                permission_server(rooms=[self.A], participants=people) as (endpoint, attempts):
            session = self.session(endpoint)
            now.at = admitted
            session.mint_token(self.token(self.DEVICE, admitted * 1000))
            now.at = newer + 1
            for cutoff in (newer, older):
                session.remove_room_participants(self.job(cutoffAtMs=cutoff * 1000))
            people[self.A] = self.joined(self.DEVICE, at=newer + 10)
            now.at = newer + 31
            session.watch_pass()
        self.assertEqual(self.removed(attempts), [self.DEVICE])

    def test_an_older_release_does_not_end_a_newer_ban(self):
        cutoff = 1_000_600
        people = {self.A: self.joined(self.DEVICE, at=cutoff - 100)}
        with self.clock(1_000_000) as now, \
                permission_server(rooms=[self.A], participants=people) as (endpoint, attempts):
            session = self.session(endpoint)
            now.at = cutoff + 1
            session.remove_room_participants(self.job(mode="ban", cutoffAtMs=cutoff * 1000))
            session.remove_room_participants(self.job(mode="release", cutoffAtMs=cutoff * 1000 - 1))
            people[self.A] = self.joined(self.DEVICE, at=cutoff + 10)
            now.at = cutoff + 31
            session.watch_pass()
            self.assertEqual(self.removed(attempts), [self.DEVICE] * 2)

            # A release that arrives again must not move a newer one back.
            session.remove_room_participants(self.job(mode="release", cutoffAtMs=cutoff * 1000 + 9_000))
            session.remove_room_participants(self.job(mode="release", cutoffAtMs=cutoff * 1000 - 1))
            result = session.remove_room_participants(self.job(mode="ban", cutoffAtMs=cutoff * 1000 + 8_000))
            self.assertEqual((result["removed"], result["skippedReleased"]), (0, 1))

    def test_a_release_also_covers_the_bare_account_identity(self):
        """'user:42' without a device is the form an older server signed."""
        cutoff = 1_000_600
        people = {self.A: self.joined("user:42", self.DEVICE, at=cutoff - 100)}
        with self.clock(1_000_000) as now, \
                permission_server(rooms=[self.A], participants=people) as (endpoint, attempts):
            session = self.session(endpoint)
            now.at = cutoff + 1
            session.remove_room_participants(self.job(mode="ban", cutoffAtMs=cutoff * 1000))
            self.assertEqual(self.removed(attempts), ["user:42", self.DEVICE])
            session.remove_room_participants(self.job(mode="release", cutoffAtMs=cutoff * 1000 + 5_000))
            people[self.A] = self.joined("user:42", self.DEVICE, at=cutoff + 10)
            now.at = cutoff + 31
            del attempts[:]
            session.watch_pass()
            self.assertEqual(self.removed(attempts), [])
            self.assertEqual(attempts, [], "a released room is still being watched")

    def test_a_release_leaves_the_kick_watch_and_other_accounts_alone(self):
        cutoff = 1_000_600
        other = "user:7:device:q"
        people = {self.A: self.joined(self.DEVICE, other, at=cutoff - 100)}
        with self.clock(1_000_000) as now, \
                permission_server(rooms=[self.A], participants=people) as (endpoint, attempts):
            session = self.session(endpoint)
            now.at = cutoff + 1
            for change in ({"mode": "kick"}, {"mode": "ban"}, {"mode": "ban", "accountPrefix": "user:7:"}):
                session.remove_room_participants(self.job(cutoffAtMs=cutoff * 1000, **change))
            now.at = cutoff + 6
            session.remove_room_participants(self.job(mode="release", cutoffAtMs=cutoff * 1000 + 5_000))
            people[self.A] = self.joined(self.DEVICE, other, at=cutoff + 10)
            now.at = cutoff + 31
            del attempts[:]
            session.watch_pass()
        self.assertEqual(self.removed(attempts), [self.DEVICE, other])

    def test_a_freshly_started_node_uses_the_join_time(self):
        """The process before this one may have let the device back in, or lifted
        the ban. Only a cut-off well after the start makes it certain."""
        start = 1_000_600
        cases = {"5 seconds after the start": (start + 5, 0),
                 "40 seconds before the start, node clock 200 behind": (start - 40, -200)}
        for mode in ("kick", "ban"):
            for name, (cutoff, skew) in cases.items():
                people = {self.A: self.joined("user:42:device:before", at=cutoff - 100)
                          + self.joined(self.DEVICE, at=cutoff + 10)}
                with self.subTest(job=mode, cutoff=name), self.clock(start + skew) as now, \
                        permission_server(rooms=[self.A], participants=people) as (endpoint, attempts):
                    session = self.session(endpoint)
                    now.at = start + 30 + skew
                    session.remove_room_participants(self.job(mode=mode, cutoffAtMs=cutoff * 1000))
                    self.assertEqual(self.removed(attempts), ["user:42:device:before"])
                    now.at += 31
                    del attempts[:]
                    session.watch_pass()
                    self.assertEqual(self.removed(attempts), ["user:42:device:before"])

    def reports_of(self, session):
        """Collect the session's job reports: {job id: (success, result, error)}."""
        reports = {}

        def report(job_id, success, result_payload=None, error_message=None):
            reports[job_id] = (success, result_payload, error_message)

        session.report_job = report
        session._watch_forever = lambda: None
        self.addCleanup(session.stop.set)
        return reports

    def wait_for(self, ready):
        deadline = time.monotonic() + 5
        while not ready() and time.monotonic() < deadline:
            time.sleep(0.01)
        self.assertTrue(ready(), "gave up waiting")

    def claimed(self, job_id, **overrides):
        return {"jobId": job_id, "kind": "media_relay", "payload": self.job(**overrides)}

    def test_a_release_acts_before_a_ban_that_is_still_waiting(self):
        """The ban was lifted while it waited behind a slow removal, and Wabi has
        let the device back in. The ban must then remove nobody."""
        cutoff = int(time.time())
        people = {self.A: self.joined(self.DEVICE, at=cutoff - 100)}
        busy, go_on = threading.Event(), threading.Event()

        def slow(_body):
            if not busy.is_set():
                busy.set()
                go_on.wait(5)

        with permission_server(rooms=[self.A], participants=people,
                               answers={"ListParticipants": slow}) as (endpoint, attempts):
            session = self.session(endpoint)
            reports = self.reports_of(session)
            session.dispatch_job(self.claimed("job-slow", accountPrefix="user:7:"))
            self.assertTrue(busy.wait(5))
            session.dispatch_job(self.claimed("job-ban", mode="ban", cutoffAtMs=cutoff * 1000))
            session.dispatch_job(self.claimed("job-release", mode="release", cutoffAtMs=cutoff * 1000 + 500))
            released_at_once = "job-release" in reports
            session.mint_token(self.token(self.DEVICE, cutoff * 1000 + 700))
            people[self.A] = self.joined(self.DEVICE, at=cutoff + 1)
            go_on.set()
            self.wait_for(lambda: len(reports) == 3)
            self.assertTrue(released_at_once, "the release waited in the removal queue")
            self.assertEqual(len(self.removed(attempts)), 0)
            self.assertEqual([reports[job][0] for job in sorted(reports)], [True] * 3)
            self.assertEqual(reports["job-ban"][1]["skippedReleased"], 1)

    def test_a_release_during_a_ban_job_is_not_undone(self):
        """The release runs beside the worker, while the ban waits for LiveKit."""
        cutoff = 1_000_600
        first, second = self.DEVICE, "user:42:device:b"
        people = {self.A: self.joined(first, second, at=cutoff - 100)}
        # Lifted during a list: nobody goes. During the first removal: only that one.
        for method, gone in (("ListRooms", []), ("ListParticipants", []), ("RemoveParticipant", [first])):
            held = {}

            def release(_body):
                held["session"].remove_room_participants(
                    self.job(mode="release", cutoffAtMs=cutoff * 1000 + 500))

            with self.subTest(during=method), self.clock(1_000_000) as now, permission_server(
                    rooms=[self.A], participants=people, answers={method: release}) as (endpoint, attempts):
                session = held["session"] = self.session(endpoint)
                now.at = cutoff + 1
                session.remove_room_participants(self.job(
                    mode="ban", cutoffAtMs=cutoff * 1000, identities=[first, second]))
                self.assertEqual(self.removed(attempts), gone)
                self.assertFalse(session._ban_watch.get(self.A), "the ban put its watch back")

    def test_a_refused_release_report_does_not_stop_the_session(self):
        """The Wabi server refuses the result of a job it has handed out again.
        On the main loop that answer would read as a revoked pairing."""
        with permission_server(rooms=[self.A]) as (endpoint, _attempts):
            session = self.session(endpoint)
            session.report_job = mock.Mock(side_effect=media_node.HttpStatusError(403, "request rejected"))
            session.dispatch_job(self.claimed("job-release", mode="release"))
            session.dispatch_job(self.claimed("job-odd", mode="release", rooms=[]))
        self.assertEqual([call.args[:2] for call in session.report_job.call_args_list],
                         [("job-release", True), ("job-odd", False)])

    def test_a_kick_is_not_logged_as_a_permission_update(self):
        lines = self.log_lines()
        with permission_server(rooms=[self.A], participants={}) as (endpoint, _attempts):
            session = self.session(endpoint)
            self.reports_of(session)
            session.handle_job(self.claimed("job-kick"))
        self.assertEqual(len([line for line in lines if "removal pass checked 1 rooms" in line]), 1)
        self.assertFalse([line for line in lines if "permissions" in line])

    def test_a_job_that_fails_still_leaves_every_room_watched(self):
        """The job stops at the first room that fails; the watch reaches the others."""
        cutoff = 1_000_600
        for mode in ("kick", "ban"):
            people = {self.A: [], self.B: self.joined(self.DEVICE, at=cutoff - 100)}
            broken = {self.A: (500, b"{}")}
            with self.subTest(job=mode), self.clock(1_000_000) as now, permission_server(
                    rooms=[self.A, self.B], participants=people,
                    answers={"ListParticipants": lambda body: broken.get(body["room"])}) as (endpoint, attempts):
                session = self.session(endpoint)
                now.at = cutoff + 1
                with self.assertRaises(media_node.ControllerError):
                    session.remove_room_participants(self.job(
                        mode=mode, cutoffAtMs=cutoff * 1000, rooms=[self.room(self.A), self.room(self.B)]))
                self.assertEqual(self.removed(attempts), [])
                now.at = cutoff + 31
                session.watch_pass()
                self.assertEqual(self.removed(attempts), [self.DEVICE])

    def test_a_failed_removal_does_not_hide_the_next_person_from_the_watch(self):
        cutoff = 1_000_600
        first, second = "user:42:device:a", "user:42:device:b"
        for mode in ("kick", "ban"):
            people = {self.A: self.joined(first, second, at=cutoff - 100)}
            with self.subTest(job=mode), self.clock(1_000_000) as now, permission_server(
                    rooms=[self.A], participants=people, answers={"RemoveParticipant": lambda body: (
                        (500, b"{}") if body["identity"] == first and now.at > cutoff + 10 else None)}
                    ) as (endpoint, attempts):
                session = self.session(endpoint)
                now.at = cutoff + 1
                session.remove_room_participants(self.job(mode=mode, cutoffAtMs=cutoff * 1000))
                del attempts[:]
                now.at = cutoff + 31
                session.watch_pass()
                self.assertEqual(self.removed(attempts), [first, second])

    def test_a_name_reaches_that_one_identity_only(self):
        """'user:42:' in identities is a name, not the whole account."""
        for mode in ("kick", "ban"):
            people = {self.A: self.joined("user:42:", self.DEVICE, *self.OTHERS, at=1_000_010)}
            with self.subTest(job=mode), self.clock(1_000_000) as now, \
                    permission_server(rooms=[self.A], participants=people) as (endpoint, attempts):
                session = self.session(endpoint)
                session.remove_room_participants(self.job(
                    mode=mode, cutoffAtMs=now.at * 1000, identities=["user:42:"]))
                now.at += 31
                session.watch_pass()
                self.assertEqual(self.removed(attempts), ["user:42:"] * 2)

    def test_many_names_never_push_the_account_out_of_the_watch(self):
        """A room holds 1024 watched entries, and the account covers every device."""
        cutoff = 1_000_600
        for mode in ("kick", "ban"):
            people = {self.A: []}
            with self.subTest(job=mode), self.clock(1_000_000) as now, \
                    permission_server(rooms=[self.A], participants=people) as (endpoint, attempts):
                session = self.session(endpoint)
                now.at = cutoff + 1
                session.remove_room_participants(self.job(mode=mode, cutoffAtMs=cutoff * 1000))
                # Later jobs of another account: their names all end later.
                for number in range(5):
                    now.at = cutoff + 2 + number
                    session.remove_room_participants(self.job(
                        mode=mode, cutoffAtMs=cutoff * 1000, accountPrefix="user:7:",
                        identities=[f"user:7:device:{number}-{one}" for one in range(256)]))
                watch = session._kick_watch if mode == "kick" else session._ban_watch
                self.assertEqual(len(watch[self.A]), media_node.WATCH_MAX_PER_ROOM)
                people[self.A] = self.joined(self.DEVICE, at=cutoff + 10)
                now.at = cutoff + 31
                session.watch_pass()
                self.assertEqual(self.removed(attempts), [self.DEVICE])

    @mock.patch.object(media_node, "MARKS_MAX_PER_ROOM", media_node.WATCH_MAX_PER_ROOM)
    def test_over_the_limit_the_oldest_admission_or_release_is_forgotten(self):
        """The room holds 1024 in this test. For a cut-off before the forgotten one
        the join time decides again."""
        cutoff = 1_000_600
        for mode in ("kick", "ban"):
            people = {self.A: self.joined("user:42:device:before", at=cutoff - 100)
                      + self.joined(self.DEVICE, at=cutoff + 10)}
            with self.subTest(job=mode), self.clock(1_000_000) as now, \
                    permission_server(rooms=[self.A], participants=people) as (endpoint, attempts):
                session = self.session(endpoint)
                now.at = cutoff + 5
                for number in [42, *range(100, 100 + media_node.WATCH_MAX_PER_ROOM)]:
                    if mode == "kick":
                        session.note_admitted(self.token(
                            f"user:{number}:device:a", cutoff * 1000 + 1_000))
                    else:
                        session.remove_room_participants(self.job(
                            mode="release", accountPrefix=f"user:{number}:", cutoffAtMs=cutoff * 1000 + 1_000))
                marks = session._mint_marks if mode == "kick" else session._release_marks
                self.assertEqual(len(marks[self.A]), media_node.WATCH_MAX_PER_ROOM)
                session.remove_room_participants(self.job(mode=mode, cutoffAtMs=cutoff * 1000))
                self.assertEqual(self.removed(attempts), ["user:42:device:before"])

    def flood(self, session, now, room, start, end, mode="kick", count=1100):
        """Between two moments Wabi lets `count` new devices of somebody else into
        one room, or lifts the bans of that many accounts there."""
        for number in range(count):
            now.at = at = start + (end - start) * number / count
            if mode == "ban":
                session._release_rooms([room], f"user:{number + 100}:", int(at * 1000))
            else:
                session.note_admitted(dict(self.token(f"user:7:device:{number}", int(at * 1000)),
                                           externalRoomName=room))

    def test_many_admissions_never_let_a_removed_account_stay(self):
        """Every new socket is a new identity, so one member can ask for thousands
        of join tokens. That must not switch the account rule off, not in another
        room and not in the same one, before the cut-off or after it."""
        cutoff = 1_009_000
        for limit in (None, 1000):  # as shipped, and a room that is full
            for kind in ("kick", "sign-out", "ban"):
                for flooded in (self.B, self.A):
                    for name, start, end in (("before", cutoff - 3600, cutoff - 60),
                                             ("after", cutoff + 2, cutoff + 540)):
                        if limit and flooded == self.A and name == "after":
                            continue  # the case below
                        people = {self.A: []}
                        with self.subTest(job=kind, limit=limit, flooded=flooded, when=name), \
                                mock.patch.object(media_node, "MARKS_MAX_PER_ROOM", create=True,
                                                  new=limit or getattr(media_node, "MARKS_MAX_PER_ROOM", None)), \
                                self.clock(1_000_000) as now, permission_server(
                                    rooms=[self.A], participants=people) as (endpoint, attempts):
                            session = self.session(endpoint)
                            if name == "before":
                                self.flood(session, now, flooded, start, end, kind)
                            now.at = cutoff + 1
                            self.run_job(session, kind, **self.cut(kind, cutoff))
                            if name == "after":
                                self.flood(session, now, flooded, start, end, kind)
                            self.assertEqual(self.returns(session, now, people, attempts, cutoff + 545,
                                                          self.DEVICE, "user:7:device:1099"), [self.DEVICE])

    def test_a_full_room_goes_back_to_the_join_time_until_the_cut_off_is_newer(self):
        """An admission that was dropped after the cut-off may be this device's, so
        only LiveKit's join time can tell. The room vouches again for later ones."""
        cutoff = 1_009_000
        people = {self.A: []}
        with mock.patch.object(media_node, "MARKS_MAX_PER_ROOM", 1000), self.clock(1_000_000) as now, \
                permission_server(rooms=[self.A], participants=people) as (endpoint, attempts):
            session = self.session(endpoint)
            now.at = cutoff + 1
            session.note_admitted(self.token(self.DEVICE, now.at * 1000))
            self.flood(session, now, self.A, cutoff + 2, cutoff + 30)
            now.at = cutoff + 35  # old marks are swept now; what the room lost still counts
            session.note_admitted(dict(self.token("user:7:device:b", now.at * 1000), externalRoomName=self.B))
            self.run_job(session, "kick", **self.cut("kick", cutoff))
            self.assertEqual(self.returns(session, now, people, attempts, cutoff + 40, self.DEVICE), [])
            now.at = cutoff + 60
            self.run_job(session, "kick", **self.cut("kick", cutoff + 60))
            self.assertEqual(self.returns(session, now, people, attempts, cutoff + 80, self.DEVICE), [self.DEVICE])
            now.at = cutoff + 3 * 3600
            session.note_admitted(self.token(self.DEVICE, now.at * 1000))
            self.assertEqual(session._mint_marks.lost, {})

    def test_the_limit_is_above_what_the_wabi_server_lets_through(self):
        """10 jobs a second with a burst of 20 (core/crates/wabi-server/src/
        app_router.rs and rate_limit.rs), for as long as an admission is kept."""
        self.assertGreaterEqual(media_node.MARKS_MAX_PER_ROOM, 10 * media_node.MARK_SECONDS + 20)

    def test_a_kick_takes_the_whole_accounts_devices_out_of_its_rooms_only(self):
        """(a) rule (ii): joined at or before the cut-off, and nothing in room B."""
        with permission_server(rooms=[self.A, self.B], participants=self.PEOPLE) as (endpoint, attempts):
            session = self.session(endpoint)
            result = session.remove_room_participants(self.job())
        self.assertEqual(self.removed(attempts), ["user:42:device:a"])
        self.assertEqual(self.listed(attempts), [self.A], "room B was listed")
        self.assertEqual(result["removed"], 1)
        self.assertEqual(result["skippedAdmitted"], 0)

    def test_a_late_kick_spares_a_device_wabi_admitted_after_its_cut_off(self):
        """(b) a token minted after the cut-off means Wabi let them in again."""
        with permission_server(rooms=[self.A], participants={self.A: self.PEOPLE[self.A][:1]}) as (endpoint, attempts):
            session = self.session(endpoint)
            session.mint_token({"operation": "mint_token", "assignedNodeId": "node-a",
                "tenantNamespace": "tenant-a", "roomId": "room-1",
                "externalRoomName": self.A, "identity": "user:42:device:a",
                "admittedAtMs": 1_002_000,
                "grants": {"canPublish": True, "canSubscribe": True,
                           "canPublishData": True, "canPublishSources": ["camera"]}})
            before = len(attempts)
            result = session.remove_room_participants(self.job(
                mode="kick", identities=["user:42:device:a"]))
        self.assertEqual(self.removed(attempts[before:]), [])
        self.assertEqual(result["skippedAdmitted"], 1)

    def test_a_kick_after_a_release_still_removes_the_device(self):
        """(c) the second reader's case: a release lifts bans, not kicks."""
        with permission_server(rooms=[self.A], participants={self.A: self.PEOPLE[self.A][:1]}) as (endpoint, attempts):
            session = self.session(endpoint)
            session.remove_room_participants(self.job(mode="release", cutoffAtMs=1_050_000))
            before = len(attempts)
            result = session.remove_room_participants(self.job())
        self.assertEqual(self.removed(attempts[before:]), ["user:42:device:a"])
        self.assertEqual(result["skippedReleased"], 0)

    def test_a_ban_remembers_the_device_for_an_hour_and_a_mint_does_not_release_it(self):
        """(d) a ban outlasts a join token, and Wabi admitting them changes nothing."""
        c = "user:42:device:c"
        people = {self.A: [{"identity": c, "joinedAt": 1020}]}
        with permission_server(rooms=[self.A], participants=people) as (endpoint, attempts):
            session = self.session(endpoint)
            session.remove_room_participants(self.job(mode="ban", identities=[c]))
            self.assertEqual(self.removed(attempts), [c])
            session.mint_token({"operation": "mint_token", "assignedNodeId": "node-a",
                "tenantNamespace": "tenant-a", "roomId": "room-1",
                "externalRoomName": self.A, "identity": c, "admittedAtMs": 9_000_000,
                "grants": {"canPublish": True, "canSubscribe": True,
                           "canPublishData": True, "canPublishSources": ["camera"]}})
            with session._room_lock:
                self.assertIn(c, session._ban_watch.get(self.A, {}),
                              "Wabi admitting the device cleared its ban watch")
            with mock.patch.object(media_node.time, "time", return_value=time.time() + 31):
                session.watch_pass()
            self.assertEqual(self.removed(attempts), [c, c], "a mint released a ban")
            with mock.patch.object(media_node.time, "time", return_value=time.time() + 3601):
                session.watch_pass()
            self.assertEqual(self.removed(attempts), [c, c], "the ban watch outlived an hour")

    def test_a_release_lifts_only_its_own_ban_watch(self):
        """(e) a release of one account's ban leaves a sign-out of everyone alone."""
        c = "user:1:signin:0123456789abcdef:device:z"
        people = {self.A: [{"identity": c, "joinedAt": 990}]}
        with permission_server(rooms=[self.A], participants=people) as (endpoint, attempts):
            session = self.session(endpoint)
            session.remove_livekit_participants({"operation": "remove_participants",
                "assignedNodeId": "node-a", "cutoffAt": 995, "rooms": [self.room()],
                "everyone": True})
            session.remove_room_participants(self.job(mode="ban", accountPrefix="user:42:"))
            session.remove_room_participants(self.job(mode="release", cutoffAtMs=2_000_000))
            seen = len(self.removed(attempts))
            with mock.patch.object(media_node.time, "time", return_value=time.time() + 31):
                session.watch_pass()
        self.assertEqual(self.removed(attempts)[seen:], [c],
                         "the release should leave the s1 account watch alone")

    def test_a_ban_after_a_release_removes_nobody_and_says_why(self):
        """(f) a release at T+50000 silences a ban whose cut-off is T."""
        with permission_server(rooms=[self.A], participants={self.A: self.PEOPLE[self.A][:1]}) as (endpoint, attempts):
            session = self.session(endpoint)
            session.remove_room_participants(self.job(mode="release", cutoffAtMs=1_050_000))
            before = len(attempts)
            result = session.remove_room_participants(self.job(mode="ban"))
        self.assertEqual(self.removed(attempts[before:]), [])
        self.assertEqual(result["skippedReleased"], 1)

    def test_bad_room_jobs_are_refused_before_any_request(self):
        """(g) every shape the record names is refused with nothing sent."""
        cases = [
            {"identities": ["user:4:device:x"]},
            {"accountPrefix": "user:"},
            {"accountPrefix": "user:42:x"},
            {"unknownKey": 1},
            {"mode": "release", "identities": ["user:42:device:a"]},
            {"rooms": [self.room(f"wabi-tenant-a-room-{n}") for n in range(65)]},
            {"rooms": [{"tenantNamespace": "tenant-b", "roomId": "room-1",
                        "externalRoomName": "wabi-tenant-b-room-1"}]},
            {"mode": "suspend"},
            {"mode": ["kick"]},
            {"mode": {"kick": 1}},
            {"accountPrefix": "user:\u00b2:"},
            {"accountPrefix": "user:\u0664\u0662:"},
            {"cutoffAtMs": int(time.time() + 3600) * 1000},
            {"mode": "ban", "cutoffAtMs": 10 ** 400},
            # A mark that far ahead would silence every ban until then.
            {"mode": "release", "cutoffAtMs": int(time.time() + 3600) * 1000},
        ]
        with permission_server(rooms=[self.A], participants={}) as (endpoint, attempts):
            for change in cases:
                with self.assertRaises(media_node.ControllerError, msg=str(change)[:60]):
                    self.session(endpoint).remove_room_participants(self.job(**change))
            for key in ("mode", "cutoffAtMs", "rooms", "accountPrefix", "identities"):
                without = self.job()
                del without[key]
                with self.assertRaises(media_node.ControllerError, msg=f"without {key}"):
                    self.session(endpoint).remove_room_participants(without)
        self.assertEqual(attempts, [], "a refused room job reached LiveKit")

    def test_the_clock_difference_a_job_may_have(self):
        """300 seconds ahead of the node's clock is accepted, one second more is not."""
        now = int(time.time())
        with mock.patch.object(media_node.time, "time", return_value=now + 0.5), \
                permission_server(rooms=[], participants={}) as (endpoint, _attempts):
            session = self.session(endpoint)
            jobs = {"sign-out": lambda at: session.remove_livekit_participants(self.account_job(cutoffAt=at))}
            for mode in ("kick", "ban", "release"):
                jobs[mode] = lambda at, mode=mode: session.remove_room_participants(
                    self.job(mode=mode, cutoffAtMs=at * 1000 + 499))
            for kind, run in jobs.items():
                with self.subTest(job=kind):
                    self.assertEqual(run(now + 300)["removed"], 0)
                    with self.assertRaises(media_node.ControllerError) as refused:
                        run(now + 301)
                    text = str(refused.exception)
                    self.assertIn("is in the future", text)
                    for part in (str(now + 301), "user:", self.A):
                        self.assertNotIn(part, text, "the refusal repeats the job")

    def test_a_cut_off_in_seconds_is_refused_and_not_reported_as_done(self):
        """Read as milliseconds it is in January 1970. The kick or the ban would
        remove nobody, and the release would leave the ban in place."""
        now = int(time.time())
        people = {self.A: self.joined(self.DEVICE, at=now - 600)}
        with permission_server(rooms=[self.A], participants=people) as (endpoint, attempts):
            for mode in ("kick", "ban", "release"):
                for cutoff in (now, now + 290, now - 30 * 86_400, 1_000_000_000):
                    with self.subTest(mode=mode, cutoff=cutoff), self.assertRaisesRegex(
                            media_node.ControllerError, "send unix milliseconds") as refused:
                        self.session(endpoint).remove_room_participants(self.job(mode=mode, cutoffAtMs=cutoff))
                    self.assertNotIn(str(cutoff), str(refused.exception))
            self.assertEqual(attempts, [], "a refused room job reached LiveKit")
            # A real one stays accepted, however late the job is.
            for cutoff in (now, now - 400 * 86_400):
                self.session(endpoint).remove_room_participants(self.job(mode="ban", cutoffAtMs=cutoff * 1000))

    def test_a_room_entry_may_carry_more_than_the_node_reads(self):
        """A server may send its whole room object."""
        people = {self.A: [{"identity": "user:42:device:a", "joinedAt": 990}]}
        for kind in ("sign-out", "kick", "ban"):
            with self.subTest(job=kind), \
                    permission_server(rooms=[self.A], participants=people) as (endpoint, attempts):
                result = self.run_job(self.session(endpoint), kind,
                                      rooms=[dict(self.room(), provider="livekit", nodeId="node-a")])
                self.assertEqual(result["removed"], 1)

    def test_a_release_makes_no_livekit_request_at_all(self):
        with permission_server(rooms=[self.A], participants={}) as (endpoint, attempts):
            self.session(endpoint).remove_room_participants(self.job(mode="release"))
        self.assertEqual(attempts, [])

    # rr-sign-out-watch-follows-job: a sign-out and a ban from the server use the
    # same watch as a kick, and name devices, ended sign-ins, accounts or everyone.
    TAG = "0123456789abcdef"
    OTHER_TAG = "fedcba9876543210"

    def signed_in(self, tag, account=42, device="a"):
        return f"user:{account}:signin:{tag}:device:{device}"

    def cut(self, kind, cutoff):
        """The cut-off field of one kind of job, from unix seconds."""
        return {"cutoffAt": cutoff} if kind == "sign-out" else {"cutoffAtMs": cutoff * 1000}

    def returns(self, session, now, people, attempts, at, *identities):
        """These devices joined just before `at`; who does the watch remove then?"""
        people[self.A] = self.joined(*identities, at=at - 5)
        now.at = at
        del attempts[:]
        session.watch_pass()
        return self.removed(attempts)

    def test_a_named_device_that_joins_after_a_sign_out_is_removed(self):
        """The job names a token that was not used yet. The session has only just
        started, so nothing but the name or the ended sign-in can be used."""
        ended, named = self.signed_in(self.TAG), self.DEVICE
        other = self.signed_in(self.OTHER_TAG)
        for name, change, gone in (("device", {"identities": [named]}, named),
                                   ("sign-in", {"signInTags": [self.TAG]}, ended)):
            for state, rooms in (("live", [self.A]), ("not listed", [])):
                people = {self.A: []}
                with self.subTest(named=name, room=state), self.clock(1_000_000) as now, \
                        permission_server(rooms=rooms, participants=people) as (endpoint, attempts):
                    session = self.session(endpoint)
                    result = self.run_job(session, "sign-out", cutoffAt=now.at, accountPrefixes=[], **change)
                    self.assertEqual(result, {"removed": 0, "notPresent": 0, "roomsChecked": len(rooms)})
                    rooms[:] = [self.A]
                    self.assertEqual(self.returns(session, now, people, attempts, 1_000_031,
                                                  named, ended, other, *self.OTHERS), [gone])

    def test_a_device_that_reconnected_after_the_cut_off_without_wabi_is_removed(self):
        """LiveKit gives a client that reconnects by itself a new join time. This
        process has seen every admission since the cut-off, so it knows better."""
        cutoff = 1_000_600
        for name, change, also in (("account", {}, []),
                                   ("everyone", {"accountPrefixes": [], "everyone": True}, ["user:7:device:q"])):
            people = {self.A: self.joined(self.DEVICE, "user:7:device:q", at=cutoff + 1)}
            with self.subTest(rule=name), self.clock(1_000_000) as now, \
                    permission_server(rooms=[self.A], participants=people) as (endpoint, attempts):
                session = self.session(endpoint)
                now.at = cutoff + 2
                self.run_job(session, "sign-out", cutoffAt=cutoff, **change)
                self.assertEqual(self.removed(attempts), [self.DEVICE, *also])
                # One that was away comes back by itself.
                self.assertEqual(self.returns(session, now, people, attempts, cutoff + 31, "user:42:device:b"),
                                 ["user:42:device:b"])

    def test_wabi_letting_a_device_back_in_ends_its_sign_out_watch(self):
        """The cut-off names a whole second: a token of that same second may be
        older than the sign-out, so only a later second counts."""
        cutoff = 1_000_600
        for name, change in (("account", {}), ("everyone", {"accountPrefixes": [], "everyone": True}),
                             ("name", {"accountPrefixes": [], "identities": [self.DEVICE]})):
            for admitted, stays in ((cutoff * 1000 + 999, False), (cutoff * 1000 + 1000, True)):
                people = {self.A: self.joined(self.DEVICE, at=cutoff - 100)}
                with self.subTest(rule=name, stays=stays), self.clock(1_000_000) as now, \
                        permission_server(rooms=[self.A], participants=people) as (endpoint, attempts):
                    session = self.session(endpoint)
                    now.at = cutoff + 1
                    self.run_job(session, "sign-out", cutoffAt=cutoff, **change)
                    self.assertEqual(self.removed(attempts), [self.DEVICE])
                    session.mint_token(self.token(self.DEVICE, admitted))
                    self.assertEqual(self.returns(session, now, people, attempts, cutoff + 31, self.DEVICE),
                                     [] if stays else [self.DEVICE])
                    # The same job, run late, finds the device where Wabi let it in.
                    del attempts[:]
                    self.run_job(session, "sign-out", cutoffAt=cutoff, **change)
                    self.assertEqual(self.removed(attempts), [] if stays else [self.DEVICE])

    @mock.patch.object(media_node, "MARKS_MAX_PER_ROOM", media_node.WATCH_MAX_PER_ROOM)
    def test_an_admission_ends_a_sign_out_for_good_also_when_it_is_forgotten(self):
        """The node keeps 1024 admissions a room in this test. A device whose own is forgotten
        must not be removed again by its name."""
        cutoff = 1_000_600
        people = {self.A: self.joined(self.DEVICE, at=cutoff - 100)}
        with self.clock(1_000_000) as now, \
                permission_server(rooms=[self.A], participants=people) as (endpoint, attempts):
            session = self.session(endpoint)
            now.at = cutoff + 5
            self.run_job(session, "sign-out", cutoffAt=cutoff, identities=[self.DEVICE])
            self.assertEqual(self.removed(attempts), [self.DEVICE])
            session.mint_token(self.token(self.DEVICE, cutoff * 1000 + 4_000))
            for number in range(media_node.WATCH_MAX_PER_ROOM):
                session.note_admitted(self.token(f"user:7:device:{number}", cutoff * 1000 + 5_000))
            self.assertEqual(self.returns(session, now, people, attempts, cutoff + 31, self.DEVICE), [])

    def test_a_sign_out_uses_the_join_time_for_a_server_that_sends_no_admission_time(self):
        """Today's server sends no admittedAtMs, so the node cannot tell whether
        Wabi let the device back in; LiveKit's join time decides instead."""
        cutoff = 1_000_600
        back = "user:42:device:b"
        people = {self.A: self.joined(self.DEVICE, at=cutoff - 100)}
        with self.clock(1_000_000) as now, \
                permission_server(rooms=[self.A], participants=people) as (endpoint, attempts):
            session = self.session(endpoint)
            now.at = cutoff + 20
            session.mint_token(self.token(back))
            people[self.A] += self.joined(back, at=cutoff + 21)
            now.at = cutoff + 22
            self.run_job(session, "sign-out", cutoffAt=cutoff)
            self.assertEqual(self.removed(attempts), [self.DEVICE])
            self.assertEqual(self.returns(session, now, people, attempts, cutoff + 60, back), [])

    def test_an_ended_sign_in_stays_out_whatever_wabi_admitted(self):
        """A token job that was waiting when the sign-in ended is still signed."""
        cutoff = 1_000_600
        people = {self.A: []}
        with self.clock(1_000_000) as now, \
                permission_server(rooms=[self.A], participants=people) as (endpoint, attempts):
            session = self.session(endpoint)
            now.at = cutoff + 1
            self.run_job(session, "sign-out", cutoffAt=cutoff, accountPrefixes=[], signInTags=[self.TAG])
            session.mint_token(self.token(self.signed_in(self.TAG), cutoff * 1000 + 5_000))
            for later in (31, 3000):
                self.assertEqual(self.returns(session, now, people, attempts, cutoff + later,
                                              self.signed_in(self.TAG), self.signed_in(self.OTHER_TAG)),
                                 [self.signed_in(self.TAG)])
            self.assertEqual(self.returns(session, now, people, attempts, cutoff + 3602,
                                          self.signed_in(self.TAG)), [])

    def test_a_kept_sign_in_is_not_guessed(self):
        """'Sign out everywhere else' keeps one sign-in. A device whose identity
        names no sign-in may be that one, so it stays and is counted."""
        cutoff = 1_000_600
        kept, ended = self.signed_in(self.TAG), self.signed_in(self.OTHER_TAG)
        unknown = [self.DEVICE, "user:42:device:b"]
        everybody = [*unknown, kept, ended, "user:42"]
        lines = self.log_lines()
        for name, change in (("account", {}), ("everyone", {"accountPrefixes": [], "everyone": True}),
                             ("all rules", {"everyone": True, "signInTags": [self.TAG, self.OTHER_TAG],
                                            "identities": [kept]})):
            people = {self.A: self.joined(*everybody, at=cutoff - 100)}
            with self.subTest(rule=name), self.clock(1_000_000) as now, \
                    permission_server(rooms=[self.A], participants=people) as (endpoint, attempts):
                session = self.session(endpoint)
                now.at = cutoff + 1
                del lines[:]
                self.run_job(session, "sign-out", cutoffAt=cutoff, keepSignInTags=[self.TAG], **change)
                self.assertEqual(self.removed(attempts), [ended])
                self.assertEqual(len([line for line in lines if "removal pass skipped 3 participants "
                                      "whose identity names no sign-in" in line]), 1)
                self.assertFalse([line for line in lines if "user:" in line or self.A in line],
                                 "a log line names a person or a room")
                self.assertEqual(self.returns(session, now, people, attempts, cutoff + 31, *everybody), [ended])

    def test_a_newer_sign_out_that_keeps_nobody_is_not_weakened_by_an_older_one(self):
        """The older job kept one sign-in and runs last. The newer one ended it."""
        older, newer = 1_000_600, 1_000_620
        for first, second in ((older, newer), (newer, older)):
            people = {self.A: []}
            with self.subTest(order=(first, second)), self.clock(1_000_000) as now, \
                    permission_server(rooms=[self.A], participants=people) as (endpoint, attempts):
                session = self.session(endpoint)
                now.at = newer + 1
                for cutoff in (first, second):
                    self.run_job(session, "sign-out", cutoffAt=cutoff,
                                 keepSignInTags=[self.TAG] if cutoff == older else [])
                self.assertEqual(self.returns(session, now, people, attempts, newer + 31,
                                              self.signed_in(self.TAG), self.DEVICE),
                                 [self.signed_in(self.TAG), self.DEVICE])

    def test_a_device_that_keeps_coming_back_is_still_removed_after_the_hour(self):
        """LiveKit hands every connected device a token for the next ten minutes,
        so a device that joins again in time can always join once more."""
        cutoff = 1_000_600
        for kind in ("sign-out", "ban"):
            people = {self.A: []}
            with self.subTest(job=kind), self.clock(1_000_000) as now, \
                    permission_server(rooms=[self.A], participants=people) as (endpoint, attempts):
                session = self.session(endpoint)
                now.at = cutoff + 1
                self.run_job(session, kind, **self.cut(kind, cutoff))
                for later in range(600, 4 * 3600 + 1, 600):
                    self.assertEqual(self.returns(session, now, people, attempts, cutoff + later, self.DEVICE),
                                     [self.DEVICE], f"left in the call {later} seconds after the {kind}")
                self.assertEqual(self.returns(session, now, people, attempts, now.at + 721, self.DEVICE), [])
                self.assertEqual(attempts, [], "a watch that ended still asks LiveKit")

    def test_a_return_never_shortens_the_hour_and_goes_on_for_the_whole_account(self):
        """One early return does not end the watch twelve minutes later. A late one
        of a device not seen before keeps it going for the account's other devices
        too. A device already watched by its name prolongs only its own watch."""
        cutoff = 1_000_600
        for kind in ("sign-out", "ban"):
            people = {self.A: []}
            with self.subTest(job=kind), self.clock(1_000_000) as now, \
                    permission_server(rooms=[self.A], participants=people) as (endpoint, attempts):
                session = self.session(endpoint)
                now.at = cutoff + 1
                self.run_job(session, kind, **self.cut(kind, cutoff))
                for later, device in ((31, self.DEVICE), (3000, self.DEVICE), (3500, "user:42:device:b"),
                                      (4100, "user:42:device:c")):
                    self.assertEqual(self.returns(session, now, people, attempts, cutoff + later, device),
                                     [device], f"left in the call {later} seconds after the {kind}")

    def test_a_kick_still_ends_after_one_hour(self):
        """L1 (a): a kick is about one hour at most, also for a device that keeps
        coming back."""
        cutoff = 1_000_600
        people = {self.A: []}
        with self.clock(1_000_000) as now, \
                permission_server(rooms=[self.A], participants=people) as (endpoint, attempts):
            session = self.session(endpoint)
            now.at = cutoff + 1
            self.run_job(session, "kick", **self.cut("kick", cutoff))
            for later in range(500, 3600, 600):
                self.assertEqual(self.returns(session, now, people, attempts, cutoff + later, self.DEVICE),
                                 [self.DEVICE])
            self.assertEqual(self.returns(session, now, people, attempts, cutoff + 4100, self.DEVICE), [])

    def test_a_second_job_starts_a_new_hour(self):
        """The same account is kicked, banned or signed out again just before the
        first hour ends."""
        first = 1_000_600
        for kind in ("sign-out", "kick", "ban"):
            people = {self.A: []}
            with self.subTest(job=kind), self.clock(1_000_000) as now, \
                    permission_server(rooms=[self.A], participants=people) as (endpoint, attempts):
                session = self.session(endpoint)
                for cutoff in (first, first + 3500):
                    now.at = cutoff + 1
                    self.run_job(session, kind, **self.cut(kind, cutoff))
                for later in (3700, 7000):
                    self.assertEqual(self.returns(session, now, people, attempts, first + later,
                                                  f"user:42:device:{later}"), [f"user:42:device:{later}"])

    def test_a_kick_beside_a_ban_or_a_sign_out_does_not_shorten_it(self):
        """All of them are due at once; the ones that may go on longer must."""
        cutoff = 1_000_600
        for kind in ("sign-out", "ban"):
            people = {self.A: []}
            with self.subTest(job=kind), self.clock(1_000_000) as now, \
                    permission_server(rooms=[self.A], participants=people) as (endpoint, attempts):
                session = self.session(endpoint)
                now.at = cutoff + 1
                for one in ("kick", kind, "kick"):
                    self.run_job(session, one, **self.cut(one, cutoff))
                for later in range(600, 2 * 3600 + 1, 600):
                    self.assertEqual(self.returns(session, now, people, attempts, cutoff + later, self.DEVICE),
                                     [self.DEVICE], f"left in the call {later} seconds after the {kind}")

    def test_a_lifted_ban_whose_release_is_lost_ends_after_an_hour(self):
        """Wabi lets the person in again and again, and the node still has the ban."""
        cutoff = 1_000_600
        people = {self.A: []}
        with self.clock(1_000_000) as now, \
                permission_server(rooms=[self.A], participants=people) as (endpoint, attempts):
            session = self.session(endpoint)
            now.at = started = cutoff + 1
            self.run_job(session, "ban", **self.cut("ban", cutoff))
            for later in range(300, 3 * 3600, 300):
                now.at = started + later - 6
                session.mint_token(self.token(self.DEVICE, int(now.at) * 1000))
                gone = self.returns(session, now, people, attempts, started + later, self.DEVICE)
                self.assertEqual(gone, [self.DEVICE] if later < 3600 else [], f"{later} seconds after the ban")

    def test_people_who_signed_in_again_stay_while_another_device_is_kept_out(self):
        """'Sign out everyone', and then most come back through Wabi, the owner
        too. A device that returns without Wabi keeps the watch alive for hours.
        The owner's client also reconnects by itself, with a new join time."""
        cutoff = 1_000_600
        owner, member = "user:1:device:a", self.signed_in(self.TAG, account=7)
        people = {self.A: self.joined(owner, self.DEVICE, at=cutoff - 100)}
        with self.clock(1_000_000) as now, \
                permission_server(rooms=[self.A], participants=people) as (endpoint, attempts):
            session = self.session(endpoint)
            now.at = cutoff + 1
            self.run_job(session, "sign-out", cutoffAt=cutoff, accountPrefixes=[], everyone=True)
            self.assertEqual(self.removed(attempts), [owner, self.DEVICE])
            now.at = cutoff + 60
            for identity in (owner, member):
                session.mint_token(self.token(identity, int(now.at) * 1000))
            for later in range(600, 5 * 3600, 600):
                self.assertEqual(
                    self.returns(session, now, people, attempts, cutoff + later, owner, member, self.DEVICE),
                    [self.DEVICE], f"{later} seconds after the sign-out")
                # Tokens for others are signed meanwhile, which sweeps old notes.
                session.mint_token(self.token("user:9:device:q", int(now.at) * 1000))

    def test_a_name_that_is_only_a_prefix_removes_nobody_else(self):
        """A name in the job is one exact identity, never a rule."""
        cutoff = 1_000_600
        people = {self.A: self.joined(self.DEVICE, "user:7:device:q", "user:4:device:x", at=cutoff - 100)}
        with self.clock(1_000_000) as now, \
                permission_server(rooms=[self.A], participants=people) as (endpoint, attempts):
            session = self.session(endpoint)
            now.at = cutoff + 1
            self.run_job(session, "sign-out", cutoffAt=cutoff, accountPrefixes=[],
                         identities=["user:", "user:42:", f"user:42:signin:{self.TAG}:"])
            now.at = cutoff + 31
            session.watch_pass()
            self.assertEqual(self.removed(attempts), [])

    def test_a_failed_sign_out_still_leaves_every_room_watched(self):
        """The job stops at the first room that fails; the watch reaches the others."""
        cutoff = 1_000_600
        people = {self.A: [], self.B: self.joined(self.DEVICE, at=cutoff - 100)}
        broken = {self.A: (500, b"{}")}
        with self.clock(1_000_000) as now, permission_server(
                rooms=[self.A, self.B], participants=people,
                answers={"ListParticipants": lambda body: broken.get(body["room"])}) as (endpoint, attempts):
            session = self.session(endpoint)
            now.at = cutoff + 1
            with self.assertRaises(media_node.ControllerError):
                self.run_job(session, "sign-out", cutoffAt=cutoff, rooms=[self.room(self.A), self.room(self.B)])
            self.assertEqual(self.removed(attempts), [])
            now.at = cutoff + 31
            session.watch_pass()
            self.assertEqual(self.removed(attempts), [self.DEVICE])

    def test_the_watch_asks_only_about_rooms_that_are_live(self):
        """One room list a pass, and no request at all when nothing is watched."""
        cutoff = 1_000_600
        rooms, answers = [self.A, self.B], {}
        with self.clock(1_000_000) as now, \
                permission_server(rooms=rooms, participants={}, answers=answers) as (endpoint, attempts):
            session = self.session(endpoint)
            session.watch_pass()
            self.assertEqual(attempts, [], "nothing is watched")
            now.at = cutoff + 1
            for kind in ("sign-out", "kick", "ban"):
                self.run_job(session, kind, rooms=[self.room(self.A), self.room(self.B)], **self.cut(kind, cutoff))
            for name, live, answer, asked in (
                    ("one", [self.B], None, [self.B]), ("none", [], None, []),
                    ("LiveKit does not say", [self.B], (500, b"{}"), [self.A, self.B])):
                with self.subTest(live=name):
                    rooms[:], answers["ListRooms"] = live, answer
                    del attempts[:]
                    session.watch_pass()
                    self.assertEqual(self.listed(attempts), asked)
                    self.assertEqual(len([path for path, _h, _b in attempts if path.endswith("ListRooms")]), 1)
            now.at = cutoff + 3602
            del attempts[:]
            session.watch_pass()
            self.assertEqual(attempts, [], "nothing is watched any more")

    def test_a_kick_that_names_a_device_still_covers_the_account(self):
        cutoff = 1_000_600
        other = "user:42:device:b"
        for mode in ("kick", "ban"):
            people = {self.A: self.joined(self.DEVICE, other, *self.OTHERS, at=cutoff - 100)}
            with self.subTest(job=mode), self.clock(1_000_000) as now, \
                    permission_server(rooms=[self.A], participants=people) as (endpoint, attempts):
                session = self.session(endpoint)
                now.at = cutoff + 1
                self.run_job(session, mode, identities=[self.DEVICE], **self.cut(mode, cutoff))
                self.assertEqual(self.removed(attempts), [self.DEVICE, other])
                self.assertEqual(self.returns(session, now, people, attempts, cutoff + 31, "user:42:device:c"),
                                 ["user:42:device:c"])

    def test_a_token_without_an_admission_time_ends_no_kick(self):
        """Today's server sends no admittedAtMs. A device that was removed, or that
        the job names, is then still removed by its name."""
        cutoff = 1_000_600
        named = "user:42:device:b"
        for kind in ("kick", "sign-out"):
            people = {self.A: self.joined(self.DEVICE, at=cutoff - 100)}
            with self.subTest(job=kind), self.clock(1_000_000) as now, \
                    permission_server(rooms=[self.A], participants=people) as (endpoint, attempts):
                session = self.session(endpoint)
                now.at = cutoff + 1
                self.run_job(session, kind, identities=[named], **self.cut(kind, cutoff))
                for device in (self.DEVICE, named):
                    session.mint_token(self.token(device))
                self.assertEqual(self.returns(session, now, people, attempts, cutoff + 31, self.DEVICE, named),
                                 [self.DEVICE, named])

    def test_after_a_token_without_an_admission_time_the_join_time_decides_for_five_minutes(self):
        """The clocks may differ by that much, so a cut-off this soon after the token
        may be from before it."""
        signed = 1_000_600
        for kind in ("kick", "sign-out"):
            for later, spared in ((0, True), (299, True), (300, False)):
                people = {self.A: []}
                with self.subTest(job=kind, later=later), self.clock(1_000_000) as now, \
                        permission_server(rooms=[self.A], participants=people) as (endpoint, attempts):
                    session = self.session(endpoint)
                    now.at = signed
                    session.mint_token(self.token(self.DEVICE))
                    now.at = signed + later
                    self.run_job(session, kind, **self.cut(kind, now.at))
                    self.assertEqual(self.returns(session, now, people, attempts, now.at + 30, self.DEVICE),
                                     [] if spared else [self.DEVICE])

    def test_a_release_leaves_the_sign_out_of_the_same_account_alone(self):
        cutoff = 1_000_600
        people = {self.A: []}
        with self.clock(1_000_000) as now, \
                permission_server(rooms=[self.A], participants=people) as (endpoint, attempts):
            session = self.session(endpoint)
            now.at = cutoff + 1
            for kind in ("sign-out", "ban"):
                self.run_job(session, kind, **self.cut(kind, cutoff))
            session.remove_room_participants(self.job(mode="release", cutoffAtMs=cutoff * 1000 + 5_000))
            self.assertEqual(self.returns(session, now, people, attempts, cutoff + 31, self.DEVICE), [self.DEVICE])

    def test_the_limits_of_a_job_at_both_edges(self):
        rooms = [self.room(f"wabi-tenant-a-room-{number}") for number in range(65)]
        names = [f"user:42:device:{number}" for number in range(257)]
        tags = [f"{number:016x}" for number in range(9)]
        prefixes = [f"user:{number}:" for number in range(1, 10)]
        fields = {"sign-out": {"rooms": rooms, "identities": names, "signInTags": tags,
                               "keepSignInTags": tags, "accountPrefixes": prefixes}}
        fields["kick"] = fields["ban"] = {"rooms": rooms, "identities": names}
        with permission_server(rooms=[], participants={}) as (endpoint, attempts):
            session = self.session(endpoint)
            for kind, limited in fields.items():
                for field, values in limited.items():
                    with self.subTest(job=kind, field=field):
                        self.assertEqual(self.run_job(session, kind, **{field: values[:-1]})["removed"], 0)
                        del attempts[:]
                        with self.assertRaises(media_node.ControllerError):
                            self.run_job(session, kind, **{field: values})
                        self.assertEqual(attempts, [], "a refused job reached LiveKit")

    def test_a_tag_must_be_hex(self):
        with permission_server(rooms=[], participants={}) as (endpoint, attempts):
            for field in ("signInTags", "keepSignInTags"):
                for tag in ("0123456789abcdeg", "0123456789abcde", "0123456789abcdef0", "\u0660" * 16):
                    with self.subTest(field=field, tag=tag), self.assertRaises(media_node.ControllerError):
                        self.run_job(self.session(endpoint), "sign-out", **{field: [tag]})
            self.assertEqual(attempts, [])
            # Upper case is the same tag.
            self.run_job(self.session(endpoint), "sign-out", signInTags=[self.TAG.upper()])

    def test_a_removal_for_another_node_is_refused_before_any_request(self):
        with permission_server(rooms=[self.A], participants=self.PEOPLE) as (endpoint, attempts):
            session = self.session(endpoint)
            for kind in ("sign-out", "kick", "ban", "release"):
                with self.subTest(job=kind), self.assertRaisesRegex(
                        media_node.ControllerError, "targeted at a different node"):
                    self.run_job(session, kind, assignedNodeId="node-b")
            session.watch_pass()
        self.assertEqual(attempts, [], "a job for another node was carried out or is watched")

    def test_many_names_never_push_a_rule_out_of_the_sign_out_watch(self):
        cutoff = 1_000_600
        people = {self.A: []}
        with self.clock(1_000_000) as now, \
                permission_server(rooms=[self.A], participants=people) as (endpoint, attempts):
            session = self.session(endpoint)
            now.at = cutoff + 1
            self.run_job(session, "sign-out", cutoffAt=cutoff, signInTags=[self.TAG])
            for number in range(5):
                now.at = cutoff + 2 + number
                self.run_job(session, "sign-out", cutoffAt=cutoff, accountPrefixes=[],
                             identities=[f"user:7:device:{number}-{one}" for one in range(256)])
            self.assertEqual(len(session._sign_out_watch[self.A]), media_node.WATCH_MAX_PER_ROOM)
            ended = self.signed_in(self.TAG, account=9)
            self.assertEqual(self.returns(session, now, people, attempts, cutoff + 31, self.DEVICE, ended),
                             [self.DEVICE, ended])

    def test_a_livekit_call_ignores_the_environments_proxy(self):
        """The call carries an admin token; nothing listens at the proxy's address."""
        proxy = dict.fromkeys(("http_proxy", "HTTP_PROXY", "all_proxy", "ALL_PROXY"), "http://127.0.0.1:9")
        with permission_server(rooms=[self.A]) as (endpoint, attempts), \
                mock.patch.dict(os.environ, {**proxy, "no_proxy": "", "NO_PROXY": ""}):
            answer = self.session(endpoint).profile.livekit_room_service("ListRooms", {}, None)
        self.assertEqual([room["name"] for room in answer["rooms"]], [self.A])
        self.assertEqual(len(attempts), 1)

    def test_a_livekit_call_waits_at_most_ten_seconds_for_an_answer(self):
        opener = mock.Mock()
        opener.open.side_effect = TimeoutError("timed out")
        profile = self.session("http://127.0.0.1:9").profile
        with mock.patch.object(media_node, "build_opener", return_value=opener), \
                self.assertRaisesRegex(media_node.ControllerError, "^LiveKit ListRooms failed$"):
            profile.livekit_room_service("ListRooms", {}, None)
        self.assertEqual(opener.open.call_args.kwargs, {"timeout": 10.0})

    def test_an_answer_over_the_limit_is_refused(self):
        """Eight MiB for the list of people, which every published track makes
        longer, and one MiB for every other answer."""
        mebibyte = 1024 * 1024
        for method, limit in (("ListParticipants", 8 * mebibyte), ("RemoveParticipant", mebibyte)):
            body = b'{"participants":[]'
            people = {self.A: self.joined(self.DEVICE, at=990)}
            for size, accepted in ((limit, True), (limit + 1, False)):
                answer = (200, body + b" " * (size - len(body) - 1) + b"}")
                for kind in ("sign-out", "kick", "ban"):
                    with self.subTest(job=kind, method=method, size=size), permission_server(
                            rooms=[self.A], participants=people, answers={method: answer}) as (endpoint, _attempts):
                        if accepted:
                            self.assertEqual(self.run_job(self.session(endpoint), kind)["roomsChecked"], 1)
                        else:
                            with self.assertRaisesRegex(media_node.ControllerError, "too large"):
                                self.run_job(self.session(endpoint), kind)

    def loud(self, characters):
        """Somebody else in room A who published a track with a very long name.
        LiveKit sends each of these characters as six."""
        return dict(self.joined("user:7:device:q", at=990)[0], tracks=[{"sid": "TR_x", "name": "\x01" * characters}])

    def test_a_long_track_name_of_somebody_else_saves_nobody(self):
        cutoff = 1_000_600
        for kind in ("sign-out", "kick", "ban"):
            for named in ([], [self.DEVICE]):
                people = {self.A: [self.loud(180_000), *self.joined(self.DEVICE, at=cutoff - 100)]}
                with self.subTest(job=kind, named=named), self.clock(1_000_000) as now, \
                        permission_server(rooms=[self.A], participants=people) as (endpoint, attempts):
                    session = self.session(endpoint)
                    now.at = cutoff + 1
                    self.assertEqual(self.run_job(session, kind, identities=named,
                                                  **self.cut(kind, cutoff))["removed"], 1)
                    now.at = cutoff + 31
                    session.watch_pass()
                    self.assertEqual(self.removed(attempts), [self.DEVICE] * 2)

    def test_a_list_that_is_too_large_does_not_save_a_device_the_job_names(self):
        """No limit is large enough for somebody who wants to break it. Nobody else
        can be found then, so the job fails and the watch goes on with the names.
        A name Wabi let back in, or whose ban it lifted, is left alone."""
        cutoff = 1_000_600
        too_long, other = [True], "user:42:device:b"
        for kind in ("sign-out", "kick", "ban"):
            people = {self.A: self.joined(self.DEVICE, "user:42:device:unnamed", at=cutoff - 100)}
            answers = {"ListParticipants": lambda _body: (200, b" " * 70_000) if too_long else None}
            with self.subTest(job=kind), mock.patch.object(
                    media_node, "MAX_LIST_RESPONSE_BYTES", 65536, create=True), \
                    mock.patch.object(media_node, "MAX_PERMISSION_RESPONSE_BYTES", 65536), \
                    self.clock(1_000_000) as now, permission_server(
                        rooms=[self.A], participants=people, answers=answers) as (endpoint, attempts):
                session = self.session(endpoint)
                now.at = cutoff + 1
                with self.assertRaisesRegex(media_node.ControllerError, "too large") as refused:
                    self.run_job(session, kind, identities=[self.DEVICE, other], **self.cut(kind, cutoff))
                self.assertEqual(sorted(self.removed(attempts)), [self.DEVICE, other])
                self.assertIn("only devices named in the job", str(refused.exception))
                now.at = cutoff + 5
                if kind == "ban":
                    session.remove_room_participants(self.job(mode="release", cutoffAtMs=now.at * 1000))
                else:
                    session.mint_token(self.token(self.DEVICE, now.at * 1000))
                left = [] if kind == "ban" else [other]
                self.assertEqual(self.returns(session, now, people, attempts, cutoff + 31), left)
                too_long.clear()
                self.assertEqual(self.returns(session, now, people, attempts, cutoff + 61, self.DEVICE, other), left)
                too_long.append(True)

    def test_a_name_that_is_only_tried_does_not_keep_the_watch_going(self):
        """While the room cannot be listed the node tries each name it holds. Only
        a device that really was there is a return."""
        cutoff = 1_000_600
        absent = self.NOT_FOUND
        for kind in ("sign-out", "ban", "kick"):
            there = [False]
            answers = {"ListParticipants": (200, b" " * 70_000),
                       "RemoveParticipant": lambda _body: None if there[0] else absent}
            with self.subTest(job=kind), mock.patch.object(
                    media_node, "MAX_LIST_RESPONSE_BYTES", 65536, create=True), \
                    self.clock(1_000_000) as now, permission_server(
                        rooms=[self.A], answers=answers) as (endpoint, attempts):
                session = self.session(endpoint)
                now.at = cutoff + 1
                with suppress(media_node.ControllerError):
                    self.run_job(session, kind, identities=[self.DEVICE], **self.cut(kind, cutoff))
                for later, back in ((600, False), (3300, True), (3900, False), (4000, True), (4700, False), (4730, False)):
                    there[0] = back
                    del attempts[:]
                    now.at = cutoff + later
                    session.watch_pass()
                    # The hour ends at 3601; a return at 3300 or 4000 adds twelve minutes.
                    watched = later < (3601 if kind == "kick" else 4720)
                    self.assertEqual(self.removed(attempts), [self.DEVICE] if watched else [], later)

    def test_names_are_not_tried_one_by_one_when_livekit_is_silent(self):
        """Each call waits up to ten seconds and a room can hold 1024 names a kind."""
        cutoff = 1_000_600
        names = [f"user:42:device:{number}" for number in range(20)]
        silent = (None, b"nonsense")
        for kind in ("sign-out", "kick", "ban"):
            for name, answers, calls in (
                    ("no list", {"ListParticipants": silent}, 0),
                    ("no removal", {"ListParticipants": (200, b" " * 70_000), "RemoveParticipant": silent}, 1)):
                with self.subTest(job=kind, silent=name), mock.patch.object(
                        media_node, "MAX_LIST_RESPONSE_BYTES", 65536, create=True), \
                        self.clock(1_000_000) as now, permission_server(
                            rooms=[self.A], answers=answers) as (endpoint, attempts):
                    session = self.session(endpoint)
                    now.at = cutoff + 1
                    with self.assertRaises(media_node.ControllerError):
                        self.run_job(session, kind, identities=names, **self.cut(kind, cutoff))
                    self.assertEqual(len(self.removed(attempts)), calls)
                    del attempts[:]
                    session.watch_pass()
                    self.assertEqual(len(self.removed(attempts)), calls)

    def test_a_token_that_was_not_signed_lets_nobody_back_in(self):
        """The admission is recorded only after the token was signed."""
        cutoff = 1_000_600
        people = {self.A: self.joined(self.DEVICE, at=cutoff - 100)}
        refused = dict(self.token(self.DEVICE, cutoff * 1000 + 4_000), grants=["canPublish"])
        for kind in ("sign-out", "kick"):
            with self.subTest(job=kind), self.clock(1_000_000) as now, \
                    permission_server(rooms=[self.A], participants=people) as (endpoint, attempts):
                session = self.session(endpoint)
                now.at = cutoff + 5
                with self.assertRaises(media_node.ControllerError):
                    session.mint_token(refused)
                self.run_job(session, kind, **self.cut(kind, cutoff))
                self.assertEqual(self.removed(attempts), [self.DEVICE])

    def test_no_log_line_and_no_error_of_a_removal_names_a_person_or_a_room(self):
        """An error is sent to the Wabi server and shown to its staff."""
        cutoff = 1_000_600
        fault = (500, json.dumps({"code": "internal", "msg": f"{self.A} {self.DEVICE}"}).encode())
        cases = {"carried out": {}, "already gone": {"RemoveParticipant": self.NOT_FOUND},
                 "a removal fails": {"RemoveParticipant": fault}, "a list fails": {"ListParticipants": fault},
                 "no room list": {"ListRooms": fault}, "not HTTP": {"ListParticipants": (None, b"nonsense")}}
        lines, errors = self.log_lines(), []
        for name, answers in cases.items():
            people = {self.A: self.joined(self.DEVICE, "user:42", at=cutoff - 100)
                      + [{"identity": "user:42:device:unknown"}]}
            for kind in ("sign-out", "kick", "ban", "release"):
                with self.subTest(job=kind, case=name), self.clock(1_000_000) as now, permission_server(
                        rooms=[self.A], participants=people, answers=answers) as (endpoint, _attempts):
                    session = self.session(endpoint)
                    session.report_job = lambda _job, _ok, result_payload=None, error_message=None: errors.append(
                        f"{result_payload} {error_message}")
                    for at in (cutoff + 1, cutoff + 9000):  # known by itself, and by the join time
                        now.at = at
                        session._run_removal("job-1", self.account_job(cutoffAt=cutoff) if kind == "sign-out"
                                             else self.job(mode=kind, cutoffAtMs=cutoff * 1000))
                        session.watch_pass()
        self.assertEqual(len(errors), 2 * 4 * len(cases))
        self.assertTrue([line for line in lines if "removal job failed" in line])
        self.assertTrue([line for line in lines if "watch could not" in line])
        for text in lines + errors:
            for part in ("user:", self.A, "room-1"):
                self.assertNotIn(part, text)

    def test_the_watch_looks_when_nobody_can_guess_and_survives_a_fault(self):
        """At most 30 seconds apart, and never at a time that an app can work out
        from the last look. At a fixed 30 seconds a banned app that stepped out for
        each look was never seen, and its ban ended after the hour."""
        lines, waits, passes = self.log_lines(), [], []
        session = self.session("http://127.0.0.1:9")
        session.stop = SimpleNamespace(wait=lambda seconds: waits.append(seconds) or len(waits) > 300)

        def fail():
            passes.append(len(waits))
            raise RuntimeError(f"{self.A} {self.DEVICE}")

        session.watch_pass = fail
        session._watch_forever()
        self.assertGreaterEqual(min(waits), 10)
        self.assertLessEqual(max(waits), 30)
        self.assertGreater(len(set(waits)), 10, "the times between two looks can be guessed")
        self.assertEqual(passes, list(range(1, 301)))
        self.assertEqual(lines, [f"{session.label}: watch pass failed: RuntimeError"] * 300)


class WabiJobQueue:
    """A Wabi server's job queue in memory, by the rules of
    core/crates/wabi-server/src/jobs/mod.rs (claim_next and report_result).

    The oldest Pending job is handed out first. A failed result adds one retry and
    puts the job back at once; above two retries it is DeadLettered. A result for a
    job that is not Running is refused with 403.
    """

    def __init__(self, *payloads):
        self.lock = threading.Lock()
        self.jobs = [{"jobId": f"job-{number}", "status": "Pending", "retries": 0, "error": None,
                      "result": None, "payload": payload} for number, payload in enumerate(payloads)]
        self.results = []  # (job id, success) of every result sent, also a refused one
        # What a result meets on its way: a function of the job id that may raise.
        self.trouble = lambda _job_id: None

    def claim(self):
        with self.lock:
            for job in self.jobs:
                if job["status"] == "Pending":
                    job["status"] = "Running"
                    return {"jobId": job["jobId"], "kind": "media_relay", "payload": job["payload"]}
        return None

    def report(self, job_id, success, result_payload=None, error_message=None):
        with self.lock:
            self.results.append((job_id, success))
            self.trouble(job_id)
            self.settle(job_id, success, result_payload, error_message)

    def settle(self, job_id, success, result, error):
        job = next(job for job in self.jobs if job["jobId"] == job_id)
        if job["status"] != "Running":
            raise media_node.HttpStatusError(403, "request rejected")
        job.update(error=error, result=result, status="Completed")
        if not success:
            job["retries"] += 1
            job["status"] = "Pending" if job["retries"] <= 2 else "DeadLettered"

    def statuses(self):
        with self.lock:
            return dict(Counter(job["status"] for job in self.jobs))

    def settled(self):
        return not {"Pending", "Running"} & set(self.statuses())


class MediaNodeRemovalWorkerTests(unittest.TestCase):
    """rr-removal-jobs-not-lost: what happens to a removal job between the claim
    and the result. The Wabi server is the queue above, or the silent socket in
    one test; no real Wabi server was tried."""

    # As shipped, read before a test makes them shorter.
    GAP = media_node.REMOVAL_GAP_SECONDS
    STOPPING = (media_node.HAND_BACK_SECONDS, media_node.STOP_REPORT_TIMEOUT_SECONDS,
                media_node.STOP_SECONDS)
    ROOM = {"tenantNamespace": "tenant-a", "roomId": "room-1",
            "externalRoomName": "wabi-tenant-a-room-1"}
    REMOVAL = {"operation": "remove_participants", "assignedNodeId": "node-a", "cutoffAt": 1_000,
               "rooms": [ROOM], "accountPrefixes": ["user:42:"]}
    TOKEN = {"operation": "mint_token", "assignedNodeId": "node-a", **ROOM,
             "identity": "user:42:device:a", "grants": ALL_GRANTS}
    DONE = {"removed": 0, "notPresent": 0, "roomsChecked": 1}

    def setUp(self):
        self.patch("REMOVAL_GAP_SECONDS", 0)
        self.patch("REMOVAL_IDLE_SECONDS", 0.05)
        self.lines = []
        self.patch("log", self.lines.append)

    def patch(self, name, value):
        patched = mock.patch.object(media_node, name, value)
        patched.start()
        self.addCleanup(patched.stop)

    def session(self, server, endpoint="http://127.0.0.1:9", remove=None):
        """A session whose Wabi server is `server` and whose sign-out job is `remove`."""
        with mock.patch.dict(os.environ, {
                "LIVEKIT_API_KEY": "test-key", "LIVEKIT_API_SECRET": "test-secret"}):
            profile = media_node.MediaProfile({
                "name": "Test Node", "provider": "livekit", "sfuEndpoint": endpoint, "authorities": []})
        profile.poll_seconds = 0.05
        session = media_node.AuthoritySession({}, {
            "authorityUrl": "https://authority.example.test", "nodeId": "node-a",
            "nodeSecret": "node-secret", "authorityNodeId": "authority-a",
            "tenantNamespace": "tenant-a"}, profile, threading.Event())
        session.heartbeat = session.advertise = session._watch_forever = lambda: None
        session.claim_job, session.report_job = server.claim, server.report
        if remove is not None:
            session.remove_livekit_participants = remove
        self.addCleanup(session.stop.set)
        return session

    def start(self, session):
        thread = threading.Thread(target=session.run, daemon=True)
        thread.start()
        return thread

    def stop(self, session, thread, within=5.0):
        """Stop the session; returns how long run() took to end."""
        started = time.monotonic()
        session.stop.set()
        thread.join(within)
        self.assertFalse(thread.is_alive(), f"run() did not end within {within} seconds")
        return time.monotonic() - started

    def wait_for(self, ready, seconds=5.0):
        deadline = time.monotonic() + seconds
        while not ready() and time.monotonic() < deadline:
            time.sleep(0.005)
        self.assertTrue(ready(), "gave up waiting")

    def outcome(self, session, server, thread=None, seconds=5.0):
        """Run until no job is waiting or running, then stop. Returns how the jobs
        stood before the stop, because a stopping node sends what it still has."""
        thread = thread or self.start(session)
        with suppress(AssertionError):
            self.wait_for(server.settled, seconds)
        before = server.statuses()
        self.stop(session, thread)
        return before

    def held(self):
        """A removal that starts and then waits until the test lets it go on."""
        started, go_on = threading.Event(), threading.Event()
        self.addCleanup(go_on.set)

        def remove(_payload):
            started.set()
            go_on.wait(10)
            return self.DONE

        return remove, started, go_on

    def test_forty_removals_at_once_are_all_carried_out(self):
        """The server hands a refused job out again at once, so a queue that is too
        short uses up its three attempts within milliseconds."""
        server = WabiJobQueue(*[self.REMOVAL] * 40)

        def remove(_payload):
            time.sleep(0.01)
            return self.DONE

        session = self.session(server, remove=remove)
        self.assertEqual(self.outcome(session, server), {"Completed": 40})
        self.assertEqual([job["retries"] for job in server.jobs], [0] * 40)

    def test_a_full_queue_loses_no_removal_and_delays_no_join_token(self):
        self.patch("MAX_QUEUED_REMOVALS", 2)
        server = WabiJobQueue(*[self.REMOVAL] * 12, self.TOKEN)
        hold, started, go_on = self.held()

        def remove(payload):
            time.sleep(0.06)  # longer than poll_seconds, so a job handed back is claimed in time
            return hold(payload)

        session = self.session(server, remove=remove)
        thread = self.start(session)
        self.wait_for(started.is_set)
        # The first removal is still under way: 1 runs, at most 2 wait, the rest has no room.
        self.wait_for(lambda: server.jobs[-1]["status"] == "Completed", seconds=1.0)
        self.assertEqual(server.statuses(), {"Running": 12, "Completed": 1})
        self.assertEqual(server.results, [("job-12", True)], "a refusal was sent before there was room")
        self.assertLessEqual(session._removal_jobs.qsize(), 2, "more jobs wait than the limit allows")
        go_on.set()
        self.assertEqual(self.outcome(session, server, thread), {"Completed": 13})

    def test_a_busy_wabi_server_is_asked_again_after_a_second(self):
        """The server allows ten claims a second and hands jobs out in order. The
        token behind a long row of removals must not wait for whole poll times."""
        for status, pause in ((429, 1.0), (500, 5.0)):
            server = WabiJobQueue(self.REMOVAL, self.TOKEN)
            session = self.session(server, remove=lambda _payload: self.DONE)
            session.profile.poll_seconds = 5.0
            refused, waits = [True], []

            def claim():
                if server.jobs[0]["status"] != "Pending" and refused:
                    refused.clear()
                    raise media_node.HttpStatusError(status, "request rejected")
                return server.claim()

            session.claim_job = claim
            session._expect_removal = lambda _job_id: None  # no worker: only the main loop is looked at
            session.stop = SimpleNamespace(is_set=lambda: len(waits) > 1, wait=waits.append, set=lambda: None)
            with self.subTest(status=status):
                session._serve()
                self.assertEqual(waits, [pause, 5.0])
                self.assertEqual(server.jobs[1]["status"], "Completed")

    def test_a_result_that_got_lost_is_sent_again(self):
        """While the node is online the server never hands a Running job out again,
        so a lost result would leave it Running for good."""
        lost = {"no answer": media_node.ControllerError("network error"),
                "a dropped connection": ConnectionResetError("dropped"),
                "a slow server": media_node.HttpStatusError(408, "request rejected"),
                "too many requests": media_node.HttpStatusError(429, "request rejected"),
                "a server fault": media_node.HttpStatusError(500, "request rejected"),
                "a proxy without a server": media_node.HttpStatusError(503, "request rejected")}
        server = WabiJobQueue(*[self.REMOVAL] * len(lost))
        errors = {f"job-{number}": [error] * 2 for number, error in enumerate(lost.values())}

        def trouble(job_id):
            if errors[job_id]:
                raise errors[job_id].pop()

        server.trouble = trouble
        session = self.session(server, remove=lambda _payload: self.DONE)
        self.assertEqual(self.outcome(session, server, seconds=3.0), {"Completed": len(lost)})
        self.assertEqual([job["result"] for job in server.jobs], [self.DONE] * len(lost))

    def test_the_lost_result_of_a_release_is_sent_again(self):
        """A release runs on the main loop, also when no removal came before it."""
        release = {"operation": "remove_room_participants", "assignedNodeId": "node-a", "mode": "release",
                   "cutoffAtMs": 1_000_000, "rooms": [self.ROOM], "accountPrefix": "user:42:", "identities": []}
        server = WabiJobQueue(release)
        errors = [OSError("dropped")] * 2

        def trouble(_job_id):
            if errors:
                raise errors.pop()

        server.trouble = trouble
        self.assertEqual(self.outcome(self.session(server), server, seconds=3.0), {"Completed": 1})

    def test_a_result_that_is_refused_for_good_is_not_sent_again(self):
        """403: the job is not this node's any more. 404: the job is gone."""
        for status in (400, 403, 404):
            with self.subTest(status=status):
                server = WabiJobQueue(*[self.REMOVAL] * 4)

                def trouble(job_id):
                    if job_id == "job-0":
                        raise media_node.HttpStatusError(status, "request rejected")

                server.trouble = trouble
                session = self.session(server, remove=lambda _payload: self.DONE)
                thread = self.start(session)
                self.wait_for(lambda: server.statuses() == {"Running": 1, "Completed": 3})
                time.sleep(0.2)  # several chances to send it again
                self.stop(session, thread)
                self.assertEqual(len([job for job, _ok in server.results if job == "job-0"]), 1)

    def test_a_job_handed_out_again_is_not_answered_with_its_old_result(self):
        """The failure arrived and only the answer got lost, so the node keeps a
        failure for a job that the server has meanwhile handed out again."""
        first, second = dict(self.REMOVAL, cutoffAt=1), dict(self.REMOVAL, cutoffAt=2)
        server = WabiJobQueue(first, second)
        remove, started, go_on = self.held()
        runs = []

        def remove_or_fail(payload):
            runs.append(payload["cutoffAt"])
            if runs == [1]:
                # The other job is claimed first, so that this one waits behind it.
                self.wait_for(lambda: server.jobs[1]["status"] == "Running")
                raise media_node.ControllerError("LiveKit RemoveParticipant failed")
            return remove(payload) if payload is second else self.DONE

        def trouble(job_id):
            if server.results == [("job-0", False)]:
                server.settle(job_id, False, None, "LiveKit RemoveParticipant failed")
                raise ConnectionResetError("dropped")

        server.trouble = trouble
        session = self.session(server, remove=remove_or_fail)
        thread = self.start(session)
        self.wait_for(started.is_set)
        self.wait_for(lambda: session._removal_jobs.qsize() == 1)
        time.sleep(0.06)  # poll_seconds: from here on the kept failure could be sent
        go_on.set()
        self.assertEqual(self.outcome(session, server, thread), {"Completed": 2})
        self.assertEqual(runs, [1, 2, 1])
        self.assertEqual([ok for job, ok in server.results if job == "job-0"], [False, True])

    def test_a_new_refusal_is_not_lost_with_the_old_one(self):
        """The refusal arrives, and the main loop claims the job again and refuses
        it again before the worker has read the server's answer."""
        self.patch("MAX_QUEUED_REMOVALS", 1)
        server = WabiJobQueue(*[self.REMOVAL] * 3)
        remove, started, go_on = self.held()
        session = self.session(server, remove=remove)
        for _ in range(3):
            session.dispatch_job(server.claim())
            self.wait_for(started.is_set)
        claims = [server.claim]

        def report_while_the_main_loop_goes_on(*arguments, **results):
            server.report(*arguments, **results)
            if claims:
                session.dispatch_job(claims.pop()())

        session.report_job = report_while_the_main_loop_goes_on
        session._send_kept_report()
        self.assertEqual(server.results, [("job-2", False)])
        self.assertEqual(server.jobs[2]["status"], "Running")
        go_on.set()
        self.assertEqual(self.outcome(session, server, seconds=3.0), {"Completed": 3})

    def test_removal_results_stay_inside_the_servers_request_limit(self):
        """The server takes 10 results a second with a burst of 20 and refuses the
        rest with 429 (core/crates/wabi-server/src/app_router.rs and
        rate_limit.rs). Join tokens share that, so the worker keeps to half of it,
        also with the refusals of a full queue. All runs ten times faster here."""
        self.assertGreaterEqual(self.GAP, 0.2, "removals may use half of the server's limit")
        self.patch("REMOVAL_GAP_SECONDS", self.GAP / 10)
        self.patch("MAX_QUEUED_REMOVALS", 30)
        server = WabiJobQueue(*[self.REMOVAL] * 45)
        allowance = {"left": 20.0, "at": time.monotonic(), "refused": 0}
        sent = []

        def trouble(_job_id):
            now = time.monotonic()
            sent.append(now)
            allowance["left"] = min(20.0, allowance["left"] + (now - allowance["at"]) * 100)
            allowance["at"] = now
            if allowance["left"] < 1:
                allowance["refused"] += 1
                raise media_node.HttpStatusError(429, "request rejected")
            allowance["left"] -= 1

        server.trouble = trouble
        remove, started, go_on = self.held()
        session = self.session(server, remove=remove)
        thread = self.start(session)
        self.wait_for(lambda: server.statuses() == {"Running": 45})
        go_on.set()
        self.assertEqual(self.outcome(session, server, thread, seconds=10.0), {"Completed": 45})
        self.assertEqual(allowance["refused"], 0)
        # One finished job makes room for one refused job, also while others wait.
        self.assertEqual([ok for _job, ok in server.results[:4]], [True, False, True, False])
        self.assertGreater(min(later - earlier for earlier, later in zip(sent, sent[1:])), self.GAP / 11)

    def test_a_stopped_node_hands_back_what_it_did_not_finish(self):
        """One removal is done but its result got lost, one is under way, some wait,
        and some found the queue full."""
        self.patch("MAX_QUEUED_REMOVALS", 3)
        self.patch("HAND_BACK_SECONDS", 0.5)
        done = dict(self.REMOVAL, cutoffAt=1)
        server = WabiJobQueue(done, *[self.REMOVAL] * 7)
        remove, started, _go_on = self.held()
        unreachable = [True]

        def trouble(_job_id):
            if unreachable:
                raise ConnectionRefusedError("refused")

        server.trouble = trouble
        session = self.session(server, remove=lambda payload: (
            self.DONE if payload is done else remove(payload)))
        thread = self.start(session)
        self.wait_for(started.is_set)
        self.wait_for(lambda: server.statuses() == {"Running": 8})
        unreachable.clear()
        self.stop(session, thread)
        self.assertEqual(server.jobs[0]["status"], "Completed")
        self.assertEqual(server.statuses(), {"Completed": 1, "Pending": 7})
        self.assertEqual({job["retries"] for job in server.jobs[1:]}, {1})
        self.assertEqual({job["error"] for job in server.jobs[1:]}, {
            "the Media Node stopped before this removal ran", "removal queue is full; retry later"})

    def test_a_silent_wabi_server_does_not_hold_the_stop(self):
        """It accepts the connection and never answers. Docker kills a container
        ten seconds after asking it to stop."""
        hand_back, answer, stop = self.STOPPING
        self.assertLessEqual(hand_back + 2 * answer, stop)
        self.assertLess(stop, 10)
        self.patch("HAND_BACK_SECONDS", 0.4)
        self.patch("STOP_REPORT_TIMEOUT_SECONDS", 0.2)
        with socket.create_server(("127.0.0.1", 0)) as silent:
            server = WabiJobQueue(*[self.REMOVAL] * 6)
            remove, started, _go_on = self.held()
            session = self.session(server, remove=remove)
            session.url = f"http://127.0.0.1:{silent.getsockname()[1]}"
            del session.report_job  # the real one, over HTTP
            thread = self.start(session)
            self.wait_for(started.is_set)
            self.wait_for(lambda: server.statuses() == {"Running": 6})
            self.assertLess(self.stop(session, thread), 2.0)

    def test_main_gives_all_sessions_one_deadline(self):
        """Three Wabi servers that do not answer must not add up their waits."""
        self.patch("STOP_SECONDS", 0.4)
        urls = [f"https://{name}.example.test" for name in "abc"]
        hang, handlers = threading.Event(), []
        self.addCleanup(hang.set)

        def run(_session):
            handlers[-1](15, None)
            hang.wait(5)

        with tempfile.TemporaryDirectory() as folder:
            store = media_node.PairingStore(Path(folder) / "pairings.json")
            for number, url in enumerate(urls):
                store.put(url, {"authorityUrl": url, "authorityNodeId": f"authority-{number}",
                                "nodeId": f"node-{number}", "nodeSecret": "node-secret"})
            config = Path(folder) / "wabi.media-node.json"
            config.write_text(json.dumps({
                "provider": "livekit", "sfuEndpoint": "wss://calls.example.test",
                "authorities": [{"url": url} for url in urls]}), encoding="utf-8")
            with mock.patch.dict(os.environ, {
                    "LIVEKIT_API_KEY": "test-key", "LIVEKIT_API_SECRET": "test-secret"}), \
                    mock.patch.object(media_node.signal, "signal", lambda _number, handler: handlers.append(handler)), \
                    mock.patch.object(media_node.AuthoritySession, "run", run), \
                    mock.patch.object(sys, "argv", ["wabi-media-node.py", "--config", str(config),
                                                    "--state-dir", folder]):
                started = time.monotonic()
                self.assertEqual(media_node.main(), 0)
        self.assertLess(time.monotonic() - started, 0.8)

    def test_a_revoked_pairing_ends_the_session_without_handing_back(self):
        """The server would refuse every result, and the node goes on for others."""
        server = WabiJobQueue(*[self.REMOVAL] * 3)
        remove, started, _go_on = self.held()
        session = self.session(server, remove=remove)
        claim = server.claim

        def claim_until_revoked():
            job = claim()
            if job is None:
                raise media_node.HttpStatusError(403, "request rejected")
            return job

        session.claim_job = claim_until_revoked
        thread = self.start(session)
        thread.join(5)
        self.assertFalse(thread.is_alive())
        self.assertFalse(session.stop.is_set())
        self.assertEqual(server.results, [])

    def test_the_store_of_kept_results_has_a_limit(self):
        self.patch("MAX_KEPT_REPORTS", 3)
        server = WabiJobQueue(*[self.REMOVAL] * 5)
        session = self.session(server)
        unreachable = [True]

        def trouble(_job_id):
            if unreachable:
                raise OSError("unreachable")

        server.trouble = trouble
        for number in range(5):
            server.claim()
            session._report_removal(f"job-{number}", True, self.DONE)
        self.assertEqual(len([line for line in self.lines if "dropped 1 removal result" in line]), 2)
        unreachable.clear()
        session.stop.set()
        session.run()
        self.assertEqual([job["status"] for job in server.jobs], ["Running"] * 2 + ["Completed"] * 3)

    def test_what_a_removal_job_reports(self):
        """Through the worker: somebody already gone is no failure, a LiveKit fault
        is one, and the next job is still carried out."""
        room = self.ROOM["externalRoomName"]
        people = {room: [{"identity": "user:42:device:a", "joinedAt": 990}]}
        kinds = [self.REMOVAL, *({
            "operation": "remove_room_participants", "assignedNodeId": "node-a", "mode": mode,
            "cutoffAtMs": 1_000_000, "rooms": [self.ROOM], "accountPrefix": "user:42:", "identities": []}
            for mode in ("kick", "ban"))]
        gone = (404, json.dumps({"code": "not_found", "msg": "participant does not exist"}).encode())
        for answer, success in ((gone, True), ((500, b"{}"), False)):
            server = WabiJobQueue(*kinds, dict(self.REMOVAL, accountPrefixes=["user:7:"]))
            with self.subTest(status=answer[0]), permission_server(
                    rooms=[room], participants=people, answers={"RemoveParticipant": answer}) as (endpoint, _attempts):
                session = self.session(server, endpoint=endpoint)
                for _ in server.jobs:
                    session.dispatch_job(server.claim())
                self.wait_for(lambda: len(server.results) == 4)
                self.assertEqual([ok for _job, ok in server.results], [success] * 3 + [True])
                for job in server.jobs[:3]:
                    if success:
                        self.assertEqual((job["result"]["removed"], job["result"]["notPresent"]), (0, 1))
                    else:
                        self.assertEqual(job["error"], "LiveKit RemoveParticipant failed (HTTP 500)")

    def test_the_first_removal_job_starts_the_watch_once(self):
        server = WabiJobQueue(*[self.REMOVAL] * 3)
        session = self.session(server, remove=lambda _payload: self.DONE)
        watching = []
        session._watch_forever = lambda: watching.append(threading.current_thread().name)
        session.mint_token(self.TOKEN)
        self.assertEqual(watching, [], "nothing to watch yet")
        for _ in range(3):
            session.dispatch_job(server.claim())
        self.wait_for(server.settled)
        self.wait_for(lambda: watching)
        self.assertEqual(watching, ["watch-node-a"])


class PlainHttpTests(unittest.TestCase):
    def test_only_public_addresses_count_as_sent_in_the_clear(self):
        for url in ("http://community.example", "http://203.0.113.9:3001", "http://[2001:db8::1]:3001"):
            self.assertTrue(media_node.sent_in_the_clear(url), url)
        for url in ("https://community.example", "http://localhost:3001", "http://192.168.1.4:3001", "http://100.80.1.2",
                    "http://[fd00::1]", "http://wabi:3001", "http://nas.local:3001", "http://127.0.0.1:3001"):
            self.assertFalse(media_node.sent_in_the_clear(url), url)


if __name__ == "__main__":
    unittest.main()
