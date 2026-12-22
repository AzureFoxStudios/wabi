#!/usr/bin/env python3
"""Wabi shared Media Node controller.

One physical Media Node can pair independently with many Wabi Authorities. Each
Authority issues its own node id/secret. This controller keeps those credentials
isolated, heartbeats outbound to every Authority, advertises one physical SFU to
each, claims only media_relay jobs, activates tenant-scoped rooms, and mints
short-lived backend tokens without handing SFU root secrets to an Authority.

This is intentionally dependency-free (Python stdlib only) so the operator path
can be wrapped by one Compose profile/command without introducing a hosted
control plane.
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import hmac
from http.client import HTTPException
import json
import os
from pathlib import Path
import queue
import secrets
import signal
import threading
import time
from typing import Any
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlsplit, urlunsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

STATE_VERSION = 1
USER_AGENT = "wabi-media-node/1"
DEFAULT_HEARTBEAT_SECONDS = 30.0
DEFAULT_POLL_SECONDS = 5.0
DEFAULT_TIMEOUT_SECONDS = 20.0
DEFAULT_MEDIA_TOKEN_TTL_SECONDS = 600
MAX_MEDIA_TOKEN_TTL_SECONDS = 3600
MAX_PERMISSION_RESPONSE_BYTES = 1024 * 1024
LIVEKIT_TIMEOUT_SECONDS = 10.0
MAX_REMOVAL_ROOMS = 64
MAX_REMOVAL_TAGS = 8
MAX_REMOVAL_IDENTITIES = 256
SIGN_IN_TAG_HEX = 16
# The largest difference between the Wabi server's clock and this machine's that
# the node works with.
CLOCK_DIFFERENCE_SECONDS = 300
WATCH_SECONDS = 3600
WATCH_PERIOD_SECONDS = 30
WATCH_MAX_PER_ROOM = 1024
REMOVAL_OPERATIONS = frozenset({"remove_participants", "remove_room_participants"})


class NoCredentialRedirects(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class ControllerError(RuntimeError):
    pass


class RoomOwnershipError(ControllerError):
    """A job named a room or a community this pairing may not act in."""


class HttpStatusError(ControllerError):
    def __init__(self, status: int, body: str):
        super().__init__(f"HTTP {status}: {body[:400]}")
        self.status = status
        self.body = body


def log(message: str) -> None:
    print(f"[wabi-media-node] {message}", flush=True)


def normalize_base_url(value: str) -> str:
    value = value.strip().rstrip("/")
    if not (value.startswith("https://") or value.startswith("http://")):
        raise ControllerError("Authority URL must use http:// or https://")
    return value


def require_string(obj: dict[str, Any], key: str) -> str:
    value = obj.get(key)
    if not isinstance(value, str) or not value.strip():
        raise ControllerError(f"config field {key!r} is required")
    return value.strip()


def optional_positive_int(obj: dict[str, Any], key: str) -> int | None:
    value = obj.get(key)
    if value is None:
        return None
    if not isinstance(value, int) or isinstance(value, bool) or value <= 0:
        raise ControllerError(f"config field {key!r} must be a positive integer")
    return value


def load_json(path: Path) -> dict[str, Any]:
    try:
        raw = path.read_text(encoding="utf-8")
    except FileNotFoundError as exc:
        raise ControllerError(f"config not found: {path}") from exc
    try:
        value = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise ControllerError(f"invalid JSON in {path}: {exc}") from exc
    if not isinstance(value, dict):
        raise ControllerError(f"{path} must contain a JSON object")
    return value


def atomic_write_private_json(path: Path, value: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_name(f".{path.name}.{secrets.token_hex(8)}.tmp")
    payload = json.dumps(value, indent=2, sort_keys=True) + "\n"
    fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(payload)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temp, path)
        try:
            os.chmod(path, 0o600)
        except OSError:
            pass
    except Exception:
        try:
            temp.unlink(missing_ok=True)
        finally:
            raise


def http_json(
    method: str,
    url: str,
    body: dict[str, Any] | None = None,
    headers: dict[str, str] | None = None,
    timeout: float = DEFAULT_TIMEOUT_SECONDS,
    allow_no_content: bool = False,
) -> dict[str, Any] | None:
    encoded = None
    request_headers = {
        "Accept": "application/json",
        "User-Agent": USER_AGENT,
    }
    if body is not None:
        encoded = json.dumps(body, separators=(",", ":")).encode("utf-8")
        request_headers["Content-Type"] = "application/json"
    if headers:
        request_headers.update(headers)

    request = Request(url, data=encoded, headers=request_headers, method=method)
    try:
        with build_opener(ProxyHandler({}), NoCredentialRedirects()).open(request, timeout=timeout) as response:
            status = response.status
            raw = response.read(MAX_PERMISSION_RESPONSE_BYTES + 1)
    except HTTPError as exc:
        exc.close()
        if allow_no_content and exc.code == 204:
            return None
        # A remote error may echo the pairing secret or node credential.
        raise HttpStatusError(exc.code, "request rejected") from exc
    except URLError as exc:
        raise ControllerError(f"network error contacting {url}: {exc.reason}") from exc

    if status == 204 and allow_no_content:
        return None
    if len(raw) > MAX_PERMISSION_RESPONSE_BYTES:
        raise ControllerError("HTTP JSON response too large")
    if not raw:
        return {}
    try:
        decoded = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ControllerError(f"non-JSON response from {url}") from exc
    if not isinstance(decoded, dict):
        raise ControllerError(f"unexpected JSON response shape from {url}")
    return decoded


def _b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def sign_hs256_jwt(claims: dict[str, Any], secret: str) -> str:
    header = {"alg": "HS256", "typ": "JWT"}
    encoded_header = _b64url(json.dumps(header, separators=(",", ":")).encode("utf-8"))
    encoded_claims = _b64url(json.dumps(claims, separators=(",", ":")).encode("utf-8"))
    signing_input = f"{encoded_header}.{encoded_claims}".encode("ascii")
    signature = hmac.new(secret.encode("utf-8"), signing_input, hashlib.sha256).digest()
    return f"{encoded_header}.{encoded_claims}.{_b64url(signature)}"


class MediaProfile:
    def __init__(self, config: dict[str, Any]):
        self.display_name = str(config.get("name") or "Wabi Media Node").strip()
        self.provider = require_string(config, "provider").lower()
        self.sfu_endpoint = require_string(config, "sfuEndpoint").rstrip("/")
        if not self.sfu_endpoint.startswith(("https://", "http://", "wss://", "ws://")):
            raise ControllerError("sfuEndpoint must use http(s) or ws(s)")
        region = config.get("region")
        self.region = region.strip() if isinstance(region, str) and region.strip() else None
        sharing = str(config.get("sharing") or "shared").strip().lower()
        if sharing not in {"private", "shared"}:
            raise ControllerError("sharing must be 'private' or 'shared'")
        self.sharing = sharing
        self.accepting_new_rooms = bool(config.get("acceptingNewRooms", True))

        capacity = config.get("capacity") or {}
        if not isinstance(capacity, dict):
            raise ControllerError("capacity must be a JSON object")
        self.max_rooms = optional_positive_int(capacity, "maxRooms")
        self.max_participants = optional_positive_int(capacity, "maxParticipants")
        self.max_participants_per_room = optional_positive_int(
            capacity, "maxParticipantsPerRoom"
        )

        self.heartbeat_seconds = float(
            config.get("heartbeatSeconds", DEFAULT_HEARTBEAT_SECONDS)
        )
        self.poll_seconds = float(config.get("pollSeconds", DEFAULT_POLL_SECONDS))
        if self.heartbeat_seconds < 5:
            raise ControllerError("heartbeatSeconds must be at least 5")
        if self.poll_seconds < 1:
            raise ControllerError("pollSeconds must be at least 1")

        # Root backend credentials stay on the Media Node. Authorities request a
        # short-lived scoped token through the outbound job channel instead.
        self.livekit_api_key = os.environ.get("LIVEKIT_API_KEY", "").strip()
        self.livekit_api_secret = os.environ.get("LIVEKIT_API_SECRET", "").strip()

    def ensure_token_signing_ready(self) -> None:
        if self.provider != "livekit":
            return
        if not self.livekit_api_key or not self.livekit_api_secret:
            raise ControllerError(
                "LIVEKIT_API_KEY and LIVEKIT_API_SECRET are required on a LiveKit Media Node"
            )
        if self.sharing == "shared" and (
            self.livekit_api_key == "disabled" or self.livekit_api_secret == "disabled"
        ):
            raise ControllerError("shared Media Nodes may not use the placeholder LiveKit key")

    def advertisement(self) -> dict[str, Any]:
        return {
            "provider": self.provider,
            "region": self.region,
            "sharing": self.sharing,
            "sfuEndpoint": self.sfu_endpoint,
            "acceptingNewRooms": self.accepting_new_rooms,
            "maxRooms": self.max_rooms,
            "maxParticipants": self.max_participants,
            "maxParticipantsPerRoom": self.max_participants_per_room,
            # Do not invent runtime occupancy. Hard admission accounting is a
            # later layer; unknown is more honest than fake zeroes.
            "activeRooms": None,
            "activeParticipants": None,
        }

    def mint_livekit_token(self, payload: dict[str, Any]) -> dict[str, Any]:
        self.ensure_token_signing_ready()
        if self.provider != "livekit":
            raise ControllerError(f"provider {self.provider!r} cannot mint a LiveKit token")

        external_room = payload.get("externalRoomName")
        identity = payload.get("identity")
        if not isinstance(external_room, str) or not external_room:
            raise ControllerError("mint_token job missing externalRoomName")
        if not isinstance(identity, str) or not identity:
            raise ControllerError("mint_token job missing identity")

        display_name = payload.get("displayName")
        if not isinstance(display_name, str) or not display_name.strip():
            display_name = identity
        display_name = display_name.strip()[:128]

        grants = payload.get("grants") or {}
        if not isinstance(grants, dict):
            raise ControllerError("mint_token grants must be an object")
        can_publish = bool(grants.get("canPublish", False))
        can_subscribe = bool(grants.get("canSubscribe", True))
        can_publish_data = bool(grants.get("canPublishData", True))
        raw_sources = grants.get("canPublishSources") or []
        if not isinstance(raw_sources, list):
            raise ControllerError("canPublishSources must be an array")
        allowed_sources = {"camera", "microphone", "screen_share", "screen_share_audio"}
        sources = [
            source
            for source in raw_sources
            if isinstance(source, str) and source in allowed_sources
        ]
        if not can_publish:
            sources = []

        ttl = payload.get("ttlSeconds", DEFAULT_MEDIA_TOKEN_TTL_SECONDS)
        if not isinstance(ttl, int) or isinstance(ttl, bool):
            ttl = DEFAULT_MEDIA_TOKEN_TTL_SECONDS
        ttl = max(60, min(ttl, MAX_MEDIA_TOKEN_TTL_SECONDS))
        now = int(time.time())
        claims = {
            "iss": self.livekit_api_key,
            "sub": identity,
            "name": display_name,
            "nbf": now - 5,
            "iat": now,
            "exp": now + ttl,
            "video": {
                "roomJoin": True,
                "room": external_room,
                "canPublish": can_publish,
                "canSubscribe": can_subscribe,
                "canPublishData": can_publish_data,
                "canPublishSources": sources,
            },
        }
        token = sign_hs256_jwt(claims, self.livekit_api_secret)
        return {
            "token": token,
            "url": self.sfu_endpoint,
            "roomName": external_room,
            "identity": identity,
            "relayName": self.display_name,
            "source": "relay",
        }

    def update_livekit_permissions(self, payload: dict[str, Any]) -> dict[str, Any]:
        self.ensure_token_signing_ready()
        if self.provider != "livekit":
            raise ControllerError("participant permissions require a LiveKit node")
        room = payload.get("externalRoomName")
        identity = payload.get("identity")
        if not isinstance(room, str) or not room or len(room) > 512:
            raise ControllerError("permission update missing room")
        if not isinstance(identity, str) or not identity or len(identity) > 256:
            raise ControllerError("permission update missing identity")
        grants = payload.get("grants")
        if not isinstance(grants, dict) or any(
            type(grants.get(key)) is not bool
            for key in ("canPublish", "canSubscribe", "canPublishData")
        ):
            raise ControllerError("permission update requires explicit boolean grants")
        sources = grants.get("canPublishSources")
        allowed = {"camera", "microphone", "screen_share", "screen_share_audio"}
        if not isinstance(sources, list) or any(
            not isinstance(source, str) or source not in allowed for source in sources
        ):
            raise ControllerError("permission update has invalid track sources")
        permission = {
            "canPublish": grants["canPublish"],
            "canSubscribe": grants["canSubscribe"],
            "canPublishData": grants["canPublishData"],
            "canPublishSources": [source.upper() for source in sources]
            if grants["canPublish"] else [],
        }
        result = self.livekit_room_service("UpdateParticipant",
            {"room": room, "identity": identity, "permission": permission}, room)
        if not isinstance(result, dict) or result.get("identity") != identity:
            raise ControllerError("LiveKit permission response identity mismatch")
        return {"updated": True, "identity": identity, "roomName": room}

    def livekit_room_service(self, method: str, body: dict[str, Any],
                             room: str | None) -> dict[str, Any] | None:
        """Call one LiveKit RoomService method with a 60-second admin token.

        `room` names the one room a roomAdmin token is signed for. None asks for
        roomList (ListRooms), which can see every room on the server. LiveKit's
        own not_found (HTTP 404 with that code in the body) means "already gone"
        and comes back as None. Every other error raises ControllerError, also a
        404 for a method or a path LiveKit does not serve. The error holds the
        status and nothing of the body, because it is sent to the Wabi server.

        The job cannot choose an endpoint. Never replay these credentials to
        redirects or an ambient proxy, and bound the provider response. The
        answer shapes were captured from LiveKit's generated RoomService at
        livekit/protocol 17c16cf496fd, the commit livekit-server v1.13.6 pins;
        no running LiveKit server was tried. The caller must treat anything
        unexpected as "remove nobody".
        """
        self.ensure_token_signing_ready()
        if self.provider != "livekit":
            raise ControllerError("LiveKit room service requires a LiveKit node")
        endpoint = urlsplit(self.sfu_endpoint)
        if endpoint.username or endpoint.password or endpoint.query or endpoint.fragment or not endpoint.hostname:
            raise ControllerError("LiveKit endpoint must be a configured clean URL")
        scheme = {"wss": "https", "ws": "http", "https": "https", "http": "http"}.get(endpoint.scheme)
        if scheme is None:
            raise ControllerError("LiveKit endpoint has unsupported scheme")
        url = urlunsplit((scheme, endpoint.netloc, endpoint.path.rstrip("/") +
            f"/twirp/livekit.RoomService/{method}", "", ""))
        now = int(time.time())
        grant = {"roomAdmin": True, "room": room} if room is not None else {"roomList": True}
        token = sign_hs256_jwt({
            "iss": self.livekit_api_key, "nbf": now - 5, "iat": now,
            "exp": now + 60, "video": grant,
        }, self.livekit_api_secret)
        request = Request(url, data=json.dumps(body, separators=(",", ":")).encode(),
            headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
            method="POST")
        opener = build_opener(ProxyHandler({}), NoCredentialRedirects())
        try:
            with opener.open(request, timeout=LIVEKIT_TIMEOUT_SECONDS) as response:
                raw = response.read(MAX_PERMISSION_RESPONSE_BYTES + 1)
        except HTTPError as exc:
            with exc:
                gone = exc.code == 404 and _says_not_found(exc)
            if gone:
                return None
            raise ControllerError(f"LiveKit {method} failed (HTTP {exc.code})") from exc
        except (URLError, OSError, HTTPException) as exc:
            # HTTPException: a broken status line or a cut-off body.
            raise ControllerError(f"LiveKit {method} failed") from exc
        if len(raw) > MAX_PERMISSION_RESPONSE_BYTES:
            raise ControllerError(f"LiveKit {method} response too large")
        if not raw.strip():
            # An empty 200 is a successful empty message (RemoveParticipant).
            return {}
        try:
            result = json.loads(raw)
        except (ValueError, UnicodeDecodeError) as exc:
            raise ControllerError(f"invalid LiveKit {method} response") from exc
        if not isinstance(result, dict):
            raise ControllerError(f"invalid LiveKit {method} response")
        return result


def _says_not_found(answer: Any) -> bool:
    """Whether a 404 is LiveKit's own not_found.

    LiveKit sends {"code":"not_found",...} for somebody who has gone,
    {"code":"bad_route",...} for a method it does not have, and plain text for a
    path it does not serve (livekit/livekit v1.13.6 pkg/service/errors.go and
    server.go; livekit/protocol 17c16cf496fd livekit/livekit_room.twirp.go). A
    proxy in front of it may send a 404 of its own.
    """
    try:
        body = json.loads(answer.read(4096))
    except (OSError, HTTPException, ValueError):
        return False
    return isinstance(body, dict) and body.get("code") == "not_found"


def _refuse_shape(condition: bool, message: str) -> None:
    if condition:
        raise ControllerError(message)


def _refuse_future(cutoff_seconds: int, field: str, unit: str) -> None:
    """Refuse a cut-off that has not come yet, such as a time in the wrong unit.

    Everybody has joined before such a cut-off, so it would remove people who
    joined after the ban or sign-out, and a release would silence later bans.
    """
    _refuse_shape(cutoff_seconds > int(time.time()) + CLOCK_DIFFERENCE_SECONDS,
                  f"{field} is in the future: send unix {unit}, and check the clocks of the "
                  "Wabi server and the Media Node")


def _hex_tag(value: Any) -> str:
    if not isinstance(value, str) or len(value) != SIGN_IN_TAG_HEX:
        raise ControllerError("signInTags must be 16 hex characters each")
    if any(character not in "0123456789abcdefABCDEF" for character in value):
        raise ControllerError("signInTags must be 16 hex characters each")
    return value.lower()


def _account_prefix(value: Any) -> str:
    """A whole account, never a prefix of one: 'user:42:' matches user:42:… only.

    The trailing colon is what keeps 'user:4:' away from 'user:42:…'.
    """
    text = value if isinstance(value, str) else ""
    digits = text.removeprefix("user:").removesuffix(":")
    # isdigit() alone also accepts digits of other scripts.
    if not text.startswith("user:") or not text.endswith(":") \
            or not (digits.isascii() and digits.isdigit()) or len(digits) > 20:
        raise ControllerError("accountPrefixes must look like 'user:<number>:'")
    return text


def validate_removal_payload(payload: dict[str, Any]) -> dict[str, Any]:
    """Read a remove_participants job, refusing anything unexpected first.

    Every field is checked before a single request is made, because a job that
    is half understood could remove the wrong people. Unknown extra fields are
    refused too: the server that sends this is the only writer, so an unknown
    field means the two sides disagree about what will be removed. Inside a room
    entry only tenantNamespace, roomId and externalRoomName are read, and other
    keys are ignored, so a server may send its whole room object.

    cutoffAt and rooms are required. A missing list is an empty one: without
    keepSignInTags no sign-in is kept.
    """
    known = {"operation", "assignedNodeId", "cutoffAt", "rooms", "signInTags",
             "accountPrefixes", "everyone", "identities", "keepSignInTags"}
    unexpected = set(payload) - known
    _refuse_shape(bool(unexpected), "remove_participants job has unknown fields")

    cutoff = payload.get("cutoffAt")
    _refuse_shape(not isinstance(cutoff, int) or isinstance(cutoff, bool)
                  or cutoff <= 0, "remove_participants job needs a unix cutoffAt")
    _refuse_future(cutoff, "cutoffAt", "seconds")

    rooms = payload.get("rooms")
    _refuse_shape(not isinstance(rooms, list) or not rooms, "remove_participants job needs rooms")
    _refuse_shape(len(rooms) > MAX_REMOVAL_ROOMS, "remove_participants job names too many rooms")
    clean_rooms = []
    for room in rooms:
        _refuse_shape(not isinstance(room, dict), "each room must be an object")
        clean_rooms.append(room)

    def tag_list(name: str) -> list[str]:
        values = payload.get(name, [])
        _refuse_shape(not isinstance(values, list) or len(values) > MAX_REMOVAL_TAGS,
                      f"{name} must be a list of at most {MAX_REMOVAL_TAGS}")
        return [_hex_tag(value) for value in values]

    sign_in_tags = tag_list("signInTags")
    keep_sign_in_tags = tag_list("keepSignInTags")

    prefixes = payload.get("accountPrefixes", [])
    _refuse_shape(not isinstance(prefixes, list) or len(prefixes) > MAX_REMOVAL_TAGS,
                  f"accountPrefixes must be a list of at most {MAX_REMOVAL_TAGS}")
    prefixes = [_account_prefix(value) for value in prefixes]

    everyone = payload.get("everyone", False)
    _refuse_shape(type(everyone) is not bool, "everyone must be true or false")

    identities = payload.get("identities", [])
    _refuse_shape(not isinstance(identities, list) or len(identities) > MAX_REMOVAL_IDENTITIES,
                  f"identities must be a list of at most {MAX_REMOVAL_IDENTITIES}")
    for identity in identities:
        _refuse_shape(not isinstance(identity, str) or not identity.startswith("user:")
                      or len(identity) > 256, "identities must start 'user:' and be at most 256 characters")

    return {"cutoffAt": cutoff, "rooms": clean_rooms, "signInTags": set(sign_in_tags),
            "accountPrefixes": tuple(prefixes), "everyone": everyone,
            "identities": set(identities), "keepSignInTags": set(keep_sign_in_tags)}


def validate_room_removal_payload(payload: dict[str, Any]) -> dict[str, Any]:
    """Read a remove_room_participants job (a kick or a channel ban), refusing
    anything unexpected before a single request.

    L1 (a): a voice kick or a channel ban also takes the person out of that one
    LiveKit room. Unlike the s1 job this names one whole account, because that
    is what a kick or a ban is about, and a 'release' lifts the watch again.

    Every field but assignedNodeId is required; identities is [] when there is
    none. A room entry is read as in validate_removal_payload.
    """
    known = {"operation", "assignedNodeId", "mode", "cutoffAtMs", "rooms",
             "accountPrefix", "identities"}
    _refuse_shape(bool(set(payload) - known), "remove_room_participants job has unknown fields")

    mode = payload.get("mode")
    _refuse_shape(not isinstance(mode, str) or mode not in {"kick", "ban", "release"},
                  "remove_room_participants mode must be kick, ban or release")

    cutoff = payload.get("cutoffAtMs")
    _refuse_shape(not isinstance(cutoff, int) or isinstance(cutoff, bool) or cutoff <= 0,
                  "remove_room_participants job needs a unix cutoffAtMs")
    # Whole seconds: dividing a very large integer into a float would raise.
    _refuse_future(cutoff // 1000, "cutoffAtMs", "milliseconds")

    prefix = _account_prefix(payload.get("accountPrefix"))

    rooms = payload.get("rooms")
    _refuse_shape(not isinstance(rooms, list) or not rooms or len(rooms) > MAX_REMOVAL_ROOMS,
                  "remove_room_participants job needs 1 to 64 rooms")
    for room in rooms:
        _refuse_shape(not isinstance(room, dict), "each room must be an object")

    identities = payload.get("identities")
    _refuse_shape(not isinstance(identities, list) or len(identities) > MAX_REMOVAL_IDENTITIES,
                  f"identities must be a list of at most {MAX_REMOVAL_IDENTITIES}")
    for identity in identities:
        # A device of another account is never named here: a kick or ban is
        # about one whole account and must not reach past it.
        _refuse_shape(not isinstance(identity, str) or not identity.startswith(prefix)
                      or len(identity) > 256,
                      "identities must start with the account prefix and be at most 256 characters")
    if mode == "release":
        _refuse_shape(bool(identities), "a release names no identities")
    return {"mode": mode, "cutoffAtMs": cutoff, "rooms": rooms,
            "accountPrefix": prefix, "identities": list(identities)}


def _sign_in_tag(identity: str) -> str:
    """The sign-in tag inside a LiveKit identity, lowercased, or "".

    Identities carry ':signin:<16 hex>:' between the account and the device (the
    server writes them). Only that exact segment counts: a device id that merely
    happens to be 16 hex characters must not match rule (ii) and take someone
    out of a call.
    """
    marker = ":signin:"
    start = identity.find(marker)
    if start < 0:
        return ""
    tag = identity[start + len(marker):start + len(marker) + SIGN_IN_TAG_HEX]
    after = identity[start + len(marker) + SIGN_IN_TAG_HEX:start + len(marker) + SIGN_IN_TAG_HEX + 1]
    if len(tag) != SIGN_IN_TAG_HEX or after != ":":
        return ""
    if any(character not in "0123456789abcdefABCDEF" for character in tag):
        return ""
    return tag.lower()


def _joined_at_ms(person: dict[str, Any]) -> int | None:
    """When a participant joined, in unix milliseconds, or None when unknown.

    LiveKit sends joined_at in seconds and joined_at_ms in milliseconds, each as
    a string, and "0" for a time it did not set (livekit/protocol 17c16cf496fd,
    the commit livekit-server v1.13.6 pins: ParticipantInfo in
    protobufs/livekit_models.proto and the JSON options in
    livekit/livekit_room.twirp.go). The lowerCamelCase names are read too. An
    unknown time is never a reason to remove somebody.
    """
    for key, unit in (("joined_at_ms", 1), ("joinedAtMs", 1), ("joined_at", 1000), ("joinedAt", 1000)):
        value = person.get(key)
        if isinstance(value, str) and value.isascii() and value.isdigit() and len(value) <= 20:
            value = int(value)
        if isinstance(value, int) and not isinstance(value, bool) and value > 0:
            return value * unit
    return None


# What Rust's str::trim() removes (Unicode White_Space). Python's strip() also
# removes U+001C to U+001F; the server keeps those four and turns them into
# dashes, which count toward the 48-character cut.
RUST_WHITESPACE = (
    "\t\n\x0b\x0c\r \x85\xa0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006"
    "\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000"
)


def normalize_tenant_namespace(value: str) -> str:
    """Keep backend-visible tenant identifiers opaque and safe for room names.

    Ported by reading core/crates/wabi-server/src/media/mod.rs:318-337; nothing
    here runs the Rust. Leading and trailing White_Space is trimmed as Rust's
    trim() does. ASCII letters and digits become lowercase, a dash or underscore
    is kept, anything else becomes a dash, the result is cut to 48 characters and
    stripped of dashes at both ends, and an empty result becomes "tenant".
    """
    mapped = "".join(
        char.lower() if char.isascii() and char.isalnum()
        else char if char in "-_"
        else "-"
        for char in value.strip(RUST_WHITESPACE)
    )[:48]
    return mapped.strip("-") or "tenant"


def expected_room_name(tenant_namespace: str, room_id: str) -> str:
    """The only room name this node may act on for that community (mod.rs:341-349)."""
    return f"wabi-{normalize_tenant_namespace(tenant_namespace)}-{room_id}"


ROOM_ID_PREFIX = "room-"


def is_server_room_id(room_id: str) -> bool:
    """Whether a roomId is 'room-' plus something that holds no second 'room-'.

    The server writes room-<uuid> (media/mod.rs:307-309). A room name is
    wabi-<tenant>-<roomId> and a tenant may hold dashes, so a free roomId could
    carry the tail of another community's tenant and rebuild that community's
    room name. An id of this form cannot: if two different tenants built one
    name, the longer id would end in '-' plus the other id, and that id's own
    'room-' would be a second one.
    """
    rest = room_id[len(ROOM_ID_PREFIX):]
    return room_id.startswith(ROOM_ID_PREFIX) and bool(rest) and ROOM_ID_PREFIX not in rest


# Sent to the refused Wabi server and shown in its log, so it names no community,
# no room and no local path. handle_job cuts an error at 500 characters.
OTHER_COMMUNITY_REFUSAL = (
    "this pairing is bound to another community. If the Wabi server lost its media room file and "
    "has a new community id, the node operator stops the node, runs it once with "
    "--clear-community and this Authority's address, and starts it again "
    "(docs/deployment/SHARED_MEDIA_NODE_SETUP.md, section 4a)"
)
# Does not say which server is the wrong one: the node cannot know. The holder's
# address goes to the node's own log only.
SHARED_COMMUNITY_REFUSAL = (
    "another pairing on this Media Node already holds the community this job names, so the job "
    "is refused. The node operator can see which pairing in the node log "
    "(docs/deployment/SHARED_MEDIA_NODE_SETUP.md, section 4a)"
)


def saved_tenant(pairing: Any) -> str | None:
    """The community a pairings.json entry is bound to, or None when unbound.

    Only a non-empty string binds. An emptied value, a value of another type and
    an entry that is not an object all mean that no community is saved.
    """
    value = pairing.get("tenantNamespace") if isinstance(pairing, dict) else None
    return value if isinstance(value, str) and value else None


class PairingStore:
    def __init__(self, path: Path):
        self.path = path
        self._lock = threading.Lock()
        self.data = self._load()

    def _load(self) -> dict[str, Any]:
        if not self.path.exists():
            return {
                "version": STATE_VERSION,
                "physicalPublicKey": f"wabi-media-{secrets.token_hex(32)}",
                "pairings": {},
            }
        try:
            value = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise ControllerError(f"cannot read pairing state {self.path}: {exc}") from exc
        if not isinstance(value, dict) or not isinstance(value.get("pairings"), dict):
            raise ControllerError(f"invalid pairing state in {self.path}")
        value.setdefault("version", STATE_VERSION)
        value.setdefault("physicalPublicKey", f"wabi-media-{secrets.token_hex(32)}")
        return value

    @property
    def physical_public_key(self) -> str:
        return str(self.data["physicalPublicKey"])

    def get(self, authority_url: str) -> dict[str, Any] | None:
        with self._lock:
            value = self.data["pairings"].get(authority_url)
            return dict(value) if isinstance(value, dict) else None

    def put(self, authority_url: str, pairing: dict[str, Any]) -> None:
        with self._lock:
            self.data["pairings"][authority_url] = pairing
            atomic_write_private_json(self.path, self.data)

    def bind_tenant(self, authority_url: str, pairing: dict[str, Any],
                    tenant: str) -> tuple[str | None, str | None]:
        """Save the community one pairing serves, as (holder, failure).

        holder is the Authority URL of another pairing that already has this
        community; nothing changes then. The check and the write share one lock,
        so two pairings binding at once cannot both win. failure is the class
        name of a failed write, never its text, which holds the path. The entry
        then stays in memory, so a later write saves it.
        """
        wanted = normalize_tenant_namespace(tenant)
        with self._lock:
            for other_url, other in self.data["pairings"].items():
                held = saved_tenant(other)
                if other_url != authority_url and held is not None \
                        and normalize_tenant_namespace(held) == wanted:
                    return other_url, None
            self.data["pairings"][authority_url] = dict(pairing, tenantNamespace=tenant)
            try:
                atomic_write_private_json(self.path, self.data)
            except OSError as exc:
                return None, type(exc).__name__
            return None, None

    def shared_tenants(self) -> list[tuple[str, str]]:
        """Pairs of Authority URLs that are saved with the same community."""
        first_with: dict[str, str] = {}
        pairs: list[tuple[str, str]] = []
        with self._lock:
            for url in sorted(self.data["pairings"]):
                held = saved_tenant(self.data["pairings"][url])
                if held is None:
                    continue
                first = first_with.setdefault(normalize_tenant_namespace(held), url)
                if first != url:
                    pairs.append((first, url))
        return pairs

    def clear_tenant(self, authority_url: str) -> bool:
        """Forget one pairing's community and nothing else; False if none was saved."""
        with self._lock:
            entry = self.data["pairings"].get(authority_url)
            if not isinstance(entry, dict):
                raise ControllerError(f"no saved pairing for {authority_url}")
            if "tenantNamespace" not in entry:
                return False
            self.data["pairings"][authority_url] = {
                key: value for key, value in entry.items() if key != "tenantNamespace"}
            atomic_write_private_json(self.path, self.data)
            return True


class AuthoritySession:
    def __init__(
        self,
        authority_config: dict[str, Any],
        pairing: dict[str, Any],
        profile: MediaProfile,
        stop: threading.Event,
        store: "PairingStore | None" = None,
    ):
        self.config = authority_config
        self.pairing = pairing
        # Where a first-use community binding is saved. None in tests, which
        # binds in memory only and never writes a file.
        self.store = store
        self._bound_tenant: str | None = None
        # The main loop and the removal worker can both bring the first job.
        self._bind_lock = threading.Lock()
        self._binding_unsaved = False
        self.profile = profile
        self.stop = stop
        # s1-node-removes-livekit-participants. Removals run on their own
        # worker so a slow LiveKit call never holds up a join token, and the
        # watch remembers who was removed so someone holding a token LiveKit
        # itself handed out is removed again as they come back.
        self._removal_jobs: "queue.Queue[tuple[str, dict[str, Any]]]" = queue.Queue(32)
        self._watch: dict[str, dict[str, float]] = {}
        self._watch_lock = threading.Lock()
        # l1-node-removes-from-one-room. A kick and a channel ban each remember
        # what they removed, a release lifts one account's bans until Wabi lets
        # it back in, and a join token Wabi admitted after a cut-off is what
        # stops a late kick. One lock: the main loop and the worker both use it.
        self._kick_watch: dict[str, dict[str, tuple[int, float]]] = {}
        self._ban_watch: dict[str, dict[str, tuple[str, float]]] = {}
        # Each mark keeps the cut-off it carries and when this node recorded it:
        # a mark expires an hour after it was recorded, never an hour after a
        # timestamp the job chose, or a stale cut-off would erase a release.
        self._release_marks: dict[tuple[str, str], tuple[int, int]] = {}
        self._mint_marks: dict[tuple[str, str], tuple[int, int]] = {}
        self._room_lock = threading.Lock()
        self.url = normalize_base_url(str(pairing["authorityUrl"]))
        self.node_id = str(pairing["nodeId"])
        self.node_secret = str(pairing["nodeSecret"])
        self.label = str(authority_config.get("name") or self.url)

    @property
    def node_headers(self) -> dict[str, str]:
        return {"x-wabi-node-secret": self.node_secret}

    def heartbeat(self) -> None:
        body = {
            "load": {},
            "reachability": "public_reachable",
            "endpoint": self.profile.sfu_endpoint,
            "capabilities": ["media_relay"],
            "lanReachableAt": None,
        }
        http_json(
            "POST",
            f"{self.url}/api/nodes/{quote(self.node_id, safe='')}/heartbeat",
            body,
            self.node_headers,
        )

    def advertise(self) -> None:
        http_json(
            "POST",
            f"{self.url}/api/nodes/{quote(self.node_id, safe='')}/media-advertisement",
            self.profile.advertisement(),
            self.node_headers,
        )

    def claim_job(self) -> dict[str, Any] | None:
        return http_json(
            "POST",
            f"{self.url}/api/jobs/claim",
            {
                "nodeId": self.node_id,
                "nodeSecret": self.node_secret,
                "capabilities": ["media_relay"],
            },
            allow_no_content=True,
        )

    def report_job(
        self,
        job_id: str,
        success: bool,
        result_payload: dict[str, Any] | None = None,
        error_message: str | None = None,
    ) -> None:
        http_json(
            "POST",
            f"{self.url}/api/jobs/{quote(job_id, safe='')}/result",
            {
                "nodeId": self.node_id,
                "nodeSecret": self.node_secret,
                "success": success,
                "resultPayload": result_payload,
                "errorMessage": error_message,
            },
        )

    def _validate_target(self, payload: dict[str, Any]) -> None:
        assigned = payload.get("assignedNodeId")
        if assigned is not None and assigned != self.node_id:
            raise ControllerError("media_relay job is targeted at a different node")

    def _require_own_room(self, payload: dict[str, Any], room: str) -> None:
        """Refuse a room that does not belong to the community that paired this node.

        A node may be shared by several Wabi servers. The server builds room
        names as wabi-<tenant>-<roomId>, so a job naming another community's
        tenant is one this node must not sign for or act in. The roomId must have
        the form the server writes, room-<id>: anything freer could carry part of
        another community's tenant and rebuild its room name. The first community
        seen is saved in the pairing, and a later, different one is refused: the
        node operator clears it with --clear-community while the node is stopped.
        Refusals name the Authority, never the room, which may identify someone.
        """
        tenant = payload.get("tenantNamespace")
        room_id = payload.get("roomId")
        if not isinstance(tenant, str) or not tenant:
            raise RoomOwnershipError("media_relay job missing tenantNamespace")
        if not isinstance(room_id, str) or not room_id:
            raise RoomOwnershipError("media_relay job missing roomId")
        if not is_server_room_id(room_id):
            raise RoomOwnershipError(
                f"{self.label}: the job's roomId is not of the form room-<id>, so this node "
                "cannot tell which community the room belongs to")
        if room != expected_room_name(tenant, room_id):
            raise RoomOwnershipError(f"{self.label}: room does not belong to this Authority")
        self._bind_tenant(tenant)

    def _bind_tenant(self, tenant: str) -> None:
        """Save the community on first use; refuse a different one afterwards.

        A community that another pairing on this node holds is refused too, and
        this pairing then stays unbound, so its own community can still bind.
        A save that fails does not fail the job, or a full disk would refuse
        every call. The community is held in memory and the next job saves again.
        """
        with self._bind_lock:
            saved = saved_tenant(self.pairing) or self._bound_tenant
            if saved is not None and saved != tenant:
                raise RoomOwnershipError(f"{self.label}: {OTHER_COMMUNITY_REFUSAL}")
            if saved is not None and not self._binding_unsaved:
                return
            if self.store is not None:
                holder, failure = self.store.bind_tenant(self.url, self.pairing, tenant)
                if holder is not None:
                    log(f"{self.label}: refused: {self.url} named a community that the pairing for "
                        f"{holder} already holds; see docs/deployment/SHARED_MEDIA_NODE_SETUP.md, "
                        "section 4a")
                    raise RoomOwnershipError(f"{self.label}: {SHARED_COMMUNITY_REFUSAL}")
                if failure is None:
                    log(f"{self.label}: this pairing's community is saved in pairings.json")
                elif not self._binding_unsaved:
                    log(f"{self.label}: could not save this pairing's community to pairings.json "
                        f"({failure}); it is held in memory and saving is tried again with the next job")
                self._binding_unsaved = failure is not None
            self.pairing["tenantNamespace"] = tenant
            self._bound_tenant = tenant

    def activate_room(self, payload: dict[str, Any]) -> dict[str, Any]:
        self._validate_target(payload)
        room_id = payload.get("roomId")
        if not isinstance(room_id, str) or not room_id:
            raise ControllerError("activate_room job missing roomId")
        tenant = payload.get("tenantNamespace")
        external_room = payload.get("externalRoomName")
        if not isinstance(external_room, str) or not external_room:
            external_room = room_id  # legacy transition only
        else:
            self._require_own_room(payload, external_room)

        http_json(
            "POST",
            f"{self.url}/api/media/rooms/{quote(room_id, safe='')}/active",
            {
                "nodeId": self.node_id,
                "sfuEndpoint": self.profile.sfu_endpoint,
            },
            self.node_headers,
        )
        return {
            "acknowledged": True,
            "roomId": room_id,
            "tenantNamespace": tenant,
            "externalRoomName": external_room,
            "provider": self.profile.provider,
            "sfuEndpoint": self.profile.sfu_endpoint,
        }

    def mint_token(self, payload: dict[str, Any]) -> dict[str, Any]:
        self._validate_target(payload)
        self._require_own_room(payload, payload.get("externalRoomName"))
        result = self.profile.mint_livekit_token(payload)
        # A join token Wabi signed after a kick's cut-off means Wabi let this
        # device back in; the result itself never changes.
        self.note_admitted(payload)
        return result

    def update_participant_permissions(self, payload: dict[str, Any]) -> dict[str, Any]:
        self._validate_target(payload)
        self._require_own_room(payload, payload.get("externalRoomName"))
        return self.profile.update_livekit_permissions(payload)

    def remove_room_participants(self, payload: dict[str, Any]) -> dict[str, Any]:
        """A kick or a channel ban takes one account out of the named rooms
        only, or a release lifts that account's bans without asking LiveKit.

        Runs on the same worker and queue as the s1 removal, so a slow LiveKit
        call never holds up a join token. Counts only are returned and logged.
        """
        self._validate_target(payload)
        job = validate_room_removal_payload(payload)
        for room in job["rooms"]:
            self._require_own_room(room, room.get("externalRoomName"))
        names = [room["externalRoomName"] for room in job["rooms"]]
        mode, cutoff, prefix = job["mode"], job["cutoffAtMs"], job["accountPrefix"]

        if mode == "release":
            # Make no LiveKit request: a release only forgets, it never removes.
            released = self._release_rooms(names, prefix, cutoff)
            log(f"{self.label}: released the ban watch for one account in {released} rooms")
            return {"removed": 0, "notPresent": 0, "roomsChecked": 0,
                    "skippedReleased": 0, "skippedAdmitted": 0}

        live = self._live_rooms()
        wanted = [name for name in names if live is None or name in live]
        now = int(time.time())
        removed = not_present = checked = skipped_released = skipped_admitted = 0
        skipped_without_join_time = 0
        for name in wanted:
            if mode == "ban" and self._released(name, prefix, cutoff):
                skipped_released += 1
                continue
            checked += 1
            for person in self._participants(name):
                identity = person.get("identity") if isinstance(person, dict) else None
                if not isinstance(identity, str) or not identity:
                    continue
                explicit = identity in job["identities"]
                if not explicit:
                    if not (identity == prefix[:-1] or identity.startswith(prefix)):
                        continue
                    joined = _joined_at_ms(person)
                    if joined is None:
                        skipped_without_join_time += 1
                        continue
                    if joined > cutoff:
                        continue
                # Wabi handed this device a token after the cut-off, so a kick
                # for that moment is late and they are meant to be here. A ban
                # ignores this: a ban outlasts a token.
                if mode == "kick" and self._admitted_after(name, identity, cutoff):
                    skipped_admitted += 1
                    continue
                if self._remove_one(name, identity) is None:
                    not_present += 1
                else:
                    removed += 1
                self._remember_room_removal(mode, name, identity, prefix, cutoff, now)
        self._log_skipped(skipped_without_join_time)
        return {"removed": removed, "notPresent": not_present, "roomsChecked": checked,
                "skippedReleased": skipped_released, "skippedAdmitted": skipped_admitted}

    def _log_skipped(self, count: int) -> None:
        """Say how many people a pass could not place at the cut-off; never who."""
        if count:
            log(f"{self.label}: removal pass skipped {count} participants "
                "with no readable join time")

    def _released(self, room: str, prefix: str, cutoff: int) -> bool:
        """Whether a release at or after this cut-off lifted the account's bans."""
        with self._room_lock:
            mark = self._release_marks.get((room, prefix))
        return mark is not None and mark[0] > cutoff

    def _admitted_after(self, room: str, identity: str, cutoff: int) -> bool:
        """Whether Wabi handed this exact device a token after the cut-off."""
        with self._room_lock:
            admitted = self._mint_marks.get((room, identity))
        return admitted is not None and admitted[0] > cutoff

    def _release_rooms(self, names: list[str], prefix: str, cutoff: int) -> int:
        """Forget this account's bans in these rooms, and mark the release."""
        now = int(time.time())
        with self._room_lock:
            for name in names:
                ban = self._ban_watch.get(name)
                if ban:
                    for identity in [one for one in ban if one.startswith(prefix)]:
                        del ban[identity]
                    if not ban:
                        self._ban_watch.pop(name, None)
                self._release_marks[(name, prefix)] = (cutoff, now)
            self._drop_expired_marks(now)
        return len(names)

    def _remember_room_removal(self, mode: str, room: str, identity: str, prefix: str,
                               cutoff: int, now: int) -> None:
        """Remember a kick or a ban for one hour, the longest token signed here."""
        until = now + WATCH_SECONDS
        with self._room_lock:
            if mode == "kick":
                watched = self._kick_watch.setdefault(room, {})
                watched[identity] = (cutoff, until)
            else:
                watched = self._ban_watch.setdefault(room, {})
                watched[identity] = (prefix, until)
            while len(watched) > WATCH_MAX_PER_ROOM:
                del watched[min(watched, key=lambda one: watched[one][1])]
            self._drop_expired_marks(now)

    def _drop_expired_marks(self, now: int) -> None:
        for marks in (self._release_marks, self._mint_marks):
            for key in [key for key, (_value, recorded) in marks.items()
                        if recorded + WATCH_SECONDS <= now]:
                del marks[key]

    def note_admitted(self, payload: dict[str, Any]) -> None:
        """Record that Wabi admitted one device, after a token was signed.

        This is what stops a late kick removing someone Wabi has since let back
        in; it clears a kick watch only when Wabi's admission is newer than the
        kick's cut-off. It never touches a ban watch: a ban outlasts a token.
        """
        room = payload.get("externalRoomName")
        identity = payload.get("identity")
        admitted = payload.get("admittedAtMs")
        if not isinstance(room, str) or not room or not isinstance(identity, str) or not identity:
            return
        if not isinstance(admitted, int) or isinstance(admitted, bool):
            return
        now = int(time.time())
        with self._room_lock:
            self._mint_marks[(room, identity)] = (admitted, now)
            watched = self._kick_watch.get(room)
            if watched and identity in watched and admitted > watched[identity][0]:
                del watched[identity]
                if not watched:
                    self._kick_watch.pop(room, None)
            self._drop_expired_marks(now)

    def queue_removal(self, job_id: str, payload: dict[str, Any]) -> None:
        """Hand a removal job to its own worker; a full queue fails the job.

        Failing it (rather than waiting) is what the server retries on. A join
        token behind a removal pass must not wait, so nothing here blocks.
        """
        try:
            self._removal_jobs.put_nowait((job_id, payload))
        except queue.Full:
            log(f"{self.label}: removal queue full; asking the Authority to retry")
            self.report_job(job_id, False, error_message="removal queue is full; retry later")
            return
        if not getattr(self, "_removal_worker", None):
            self._removal_worker = threading.Thread(
                target=self.removal_worker, name=f"removal-{self.node_id}", daemon=True)
            self._removal_worker.start()
            if not getattr(self, "_watch_thread", None):
                self._watch_thread = threading.Thread(
                    target=self._watch_forever, name=f"watch-{self.node_id}", daemon=True)
                self._watch_thread.start()

    def removal_worker(self) -> None:
        while not self.stop.is_set():
            try:
                job_id, payload = self._removal_jobs.get(timeout=1.0)
            except queue.Empty:
                continue
            try:
                result = (self.remove_room_participants(payload)
                          if payload.get("operation") == "remove_room_participants"
                          else self.remove_livekit_participants(payload))
            except Exception as exc:  # one bad job must not stop the worker
                self._report_removal(job_id, False, error_message=str(exc)[:500])
                if isinstance(exc, RoomOwnershipError):
                    # Its text is this node's own and names no room.
                    log(f"{self.label}: removal job refused: {exc}")
                else:
                    log(f"{self.label}: removal job failed: {type(exc).__name__}")
            else:
                self._report_removal(job_id, True, result)
                log(f"{self.label}: removal pass checked {result['roomsChecked']} rooms, "
                    f"removed {result['removed']}, {result['notPresent']} already gone")

    def _report_removal(self, job_id: str, success: bool,
                        result: dict[str, Any] | None = None, error_message: str | None = None) -> None:
        try:
            self.report_job(job_id, success, result_payload=result, error_message=error_message)
        except Exception as exc:  # a lost report is the Authority's retry, not a crash
            log(f"{self.label}: could not report removal job: {type(exc).__name__}")

    def remove_livekit_participants(self, payload: dict[str, Any]) -> dict[str, Any]:
        """One removal pass: list live rooms, choose people, remove them.

        Called from the worker with the raw job payload. Everything is validated
        before any request, so a job that is only half understood removes
        nobody. The answer shapes were captured from LiveKit's own generated code
        (see livekit_room_service): anything unexpected is skipped and logged as
        a count, never guessed at.
        """
        self._validate_target(payload)
        job = validate_removal_payload(payload)
        for room in job["rooms"]:
            self._require_own_room(room, room.get("externalRoomName"))
        room_names = [room["externalRoomName"] for room in job["rooms"]]

        live = self._live_rooms()
        wanted = [name for name in room_names if live is None or name in live]
        # cutoffAt names a whole second, so the last millisecond of it counts too.
        cutoff_ms, now = job["cutoffAt"] * 1000 + 999, int(time.time())
        removed = not_present = checked = skipped_without_join_time = 0
        for name in wanted:
            checked += 1
            choice = self._choose_removals(name, job, cutoff_ms)
            skipped_without_join_time += choice.pop("skipped")
            for identity in choice["remove"]:
                outcome = self._remove_one(name, identity)
                if outcome is None:
                    not_present += 1
                else:
                    removed += 1
                    self._watch_identity(name, identity, now)
        self._log_skipped(skipped_without_join_time)
        return {"removed": removed, "notPresent": not_present, "roomsChecked": checked}

    def _live_rooms(self) -> set[str] | None:
        """LiveKit's live rooms, or None when it will not say (use every room)."""
        try:
            answer = self.profile.livekit_room_service("ListRooms", {}, None)
        except ControllerError as exc:
            log(f"{self.label}: could not list rooms; checking every named room ({exc})")
            return None
        rooms = (answer or {}).get("rooms")
        if not isinstance(rooms, list):
            log(f"{self.label}: unexpected ListRooms answer; checking every named room")
            return None
        return {room.get("name") for room in rooms if isinstance(room, dict)
                and isinstance(room.get("name"), str)}

    def _participants(self, room: str) -> list[Any]:
        """Who LiveKit lists in one room; raises when the answer is not a list.

        An answer the node cannot read must fail the job. Taken for an empty room
        it would be reported as done while everybody is still in there. LiveKit
        sends an empty list for a room it does not have, or not_found when it is
        set to ask the room's own node (livekit/livekit v1.13.6
        pkg/service/roomservice.go and roommanager.go): both mean nobody is there.

        A job stops at the first room that fails, here or in a removal: with 64
        rooms and a ten-second timeout, going on could hold the worker for more
        than ten minutes. The Wabi server gets the failure and may retry the job.
        """
        answer = self.profile.livekit_room_service("ListParticipants", {"room": room}, room)
        if answer is None:
            return []
        participants = answer.get("participants")
        if not isinstance(participants, list):
            raise ControllerError("LiveKit ListParticipants answer was not understood; "
                                  "nobody was removed from that room")
        return participants

    def _choose_removals(self, room: str, job: dict[str, Any], cutoff_ms: int) -> dict[str, Any]:
        """Who to remove from one room, by the three rules of this task.

        (i) exact identities; (ii) anybody whose sign-in tag is named, whenever
        they joined; (iii) whole accounts and 'everyone', only for people who
        joined at or before the cut-off. A participant with no readable join time
        cannot be placed on that side of the cut-off, so (iii) skips and counts
        them. Kept tags are never removed.
        """
        chosen, skipped = [], 0
        for person in self._participants(room):
            identity = person.get("identity") if isinstance(person, dict) else None
            if not isinstance(identity, str) or not identity:
                continue
            tag = _sign_in_tag(identity)
            if tag in job["keepSignInTags"]:
                continue
            if identity in job["identities"] or tag in job["signInTags"]:
                chosen.append(identity)
                continue
            whole_account = job["everyone"] and identity.startswith("user:")
            if not (whole_account or identity.startswith(job["accountPrefixes"])):
                continue
            joined = _joined_at_ms(person)
            if joined is None:
                skipped += 1
            elif joined <= cutoff_ms:
                chosen.append(identity)
        return {"remove": chosen, "skipped": skipped}

    def _remove_one(self, room: str, identity: str) -> dict[str, Any] | None:
        """Remove one participant; None means they were already gone."""
        return self.profile.livekit_room_service(
            "RemoveParticipant", {"room": room, "identity": identity}, room)

    def _watch_identity(self, room: str, identity: str, now: int) -> None:
        """Remember one removal until the longest token this node signs expires."""
        with self._watch_lock:
            watched = self._watch.setdefault(room, {})
            watched[identity] = now + WATCH_SECONDS
            while len(watched) > WATCH_MAX_PER_ROOM:
                del watched[min(watched, key=watched.__getitem__)]

    def watch_pass(self) -> None:
        """Remove watched identities that are back, and drop expired watching.

        Runs at most every WATCH_PERIOD_SECONDS. Failures are logged and never
        stop the worker: a missed pass only means someone is removed later.
        """
        now = int(time.time())
        with self._watch_lock:
            for watched in self._watch.values():
                for identity, until in list(watched.items()):
                    if until <= now:
                        del watched[identity]
            self._watch = {room: watched for room, watched in self._watch.items() if watched}
            snapshot = {room: dict(watched) for room, watched in self._watch.items()}
        # A kick and a ban watch the same way, in the same pass.
        with self._room_lock:
            for watched in self._kick_watch.values():
                for identity, (_cutoff, until) in list(watched.items()):
                    if until <= now:
                        del watched[identity]
            self._kick_watch = {room: w for room, w in self._kick_watch.items() if w}
            for watched in self._ban_watch.values():
                for identity, (_prefix, until) in list(watched.items()):
                    if until <= now:
                        del watched[identity]
            self._ban_watch = {room: w for room, w in self._ban_watch.items() if w}
            for room, watched in self._kick_watch.items():
                for identity in watched:
                    snapshot.setdefault(room, {})[identity] = watched[identity][1]
            for room, watched in self._ban_watch.items():
                for identity in watched:
                    snapshot.setdefault(room, {})[identity] = watched[identity][1]
        for room, watched in snapshot.items():
            try:
                participants = self._participants(room)
            except ControllerError as exc:
                log(f"{self.label}: watch could not list a room ({exc})")
                continue
            present = {person.get("identity") for person in participants if isinstance(person, dict)}
            for identity in [one for one in watched if one in present]:
                if self._still_watched(room, identity):
                    try:
                        self._remove_one(room, identity)
                    except ControllerError:
                        log(f"{self.label}: watch could not remove a participant; will retry")

    def _still_watched(self, room: str, identity: str) -> bool:
        """Whether any watch still holds this identity.

        Wabi admitting the device clears the kick watch, so a pass that began
        before the token was signed must not remove them afterwards.
        """
        with self._watch_lock:
            if identity in self._watch.get(room, {}):
                return True
        with self._room_lock:
            return identity in self._kick_watch.get(room, {}) or \
                identity in self._ban_watch.get(room, {})

    def _watch_forever(self) -> None:
        while not self.stop.wait(WATCH_PERIOD_SECONDS):
            try:
                self.watch_pass()
            except Exception as exc:  # never let the watch stop the worker
                log(f"{self.label}: watch pass failed: {type(exc).__name__}")

    def run(self) -> None:
        log(f"{self.label}: session started as node {self.node_id}")
        next_heartbeat = 0.0
        next_advertisement = 0.0
        while not self.stop.is_set():
            now = time.monotonic()
            try:
                if now >= next_heartbeat:
                    self.heartbeat()
                    next_heartbeat = now + self.profile.heartbeat_seconds
                if now >= next_advertisement:
                    self.advertise()
                    next_advertisement = now + self.profile.heartbeat_seconds

                job = self.claim_job()
                if job:
                    self.dispatch_job(job)
                    continue
            except HttpStatusError as exc:
                if exc.status in {401, 403}:
                    log(f"{self.label}: pairing rejected/revoked; stopping this Authority session")
                    return
                log(f"{self.label}: HTTP error: {exc}")
            except ControllerError as exc:
                log(f"{self.label}: {exc}")
            except Exception as exc:  # keep another Authority from taking down the node
                log(f"{self.label}: unexpected error: {type(exc).__name__}: {exc}")

            self.stop.wait(self.profile.poll_seconds)

    def dispatch_job(self, job: dict[str, Any]) -> None:
        """Send a removal job to its worker; run anything else on this thread.

        join tokens and grants stay on the main loop so they are never queued
        behind a slow LiveKit call, and run() goes straight back to claiming.
        """
        payload = job.get("payload")
        if isinstance(payload, dict) and payload.get("operation") in REMOVAL_OPERATIONS:
            job_id = job.get("jobId")
            if not isinstance(job_id, str) or not job_id:
                raise ControllerError("claimed job missing jobId")
            if job.get("kind") != "media_relay":
                self.report_job(job_id, False, error_message="unsupported job for media node")
                return
            self.queue_removal(job_id, payload)
            return
        self.handle_job(job)

    def handle_job(self, job: dict[str, Any]) -> None:
        job_id = job.get("jobId")
        kind = job.get("kind")
        payload = job.get("payload")
        if not isinstance(job_id, str) or not job_id:
            raise ControllerError("claimed job missing jobId")
        if kind != "media_relay" or not isinstance(payload, dict):
            self.report_job(job_id, False, error_message="unsupported job for media node")
            return

        operation = payload.get("operation") or "activate_room"
        try:
            if operation == "activate_room":
                result = self.activate_room(payload)
            elif operation == "mint_token":
                result = self.mint_token(payload)
            elif operation == "update_participant_permissions":
                result = self.update_participant_permissions(payload)
            elif operation == "remove_participants":
                result = self.remove_livekit_participants(payload)
            elif operation == "remove_room_participants":
                result = self.remove_room_participants(payload)
            else:
                raise ControllerError(f"unsupported media operation: {operation}")
        except Exception as exc:
            self.report_job(job_id, False, error_message=str(exc)[:500])
            raise
        else:
            self.report_job(job_id, True, result_payload=result)
            if operation == "activate_room":
                log(
                    f"{self.label}: activated room {result['roomId']} "
                    f"as {result['externalRoomName']}"
                )
            elif operation == "mint_token":
                log(f"{self.label}: minted scoped token for {result['identity']}")
            elif operation == "remove_participants":
                # Counts only: never log who was removed.
                log(f"{self.label}: removal pass checked {result['roomsChecked']} rooms, "
                    f"removed {result['removed']}, {result['notPresent']} already gone")
            else:
                log(f"{self.label}: updated participant permissions")


def pair_authority(
    authority: dict[str, Any],
    profile: MediaProfile,
    store: PairingStore,
) -> dict[str, Any] | None:
    url = normalize_base_url(require_string(authority, "url"))
    existing = store.get(url)
    if existing:
        return existing

    token = authority.get("pairingToken")
    if not isinstance(token, str) or not token.strip():
        log(f"{url}: no saved pairing and no pairingToken; skipping")
        return None

    label = str(authority.get("name") or profile.display_name).strip()
    body = {
        "token": token.strip(),
        "displayName": label,
        "publicKey": store.physical_public_key,
        "reachability": "public_reachable",
        "endpoint": profile.sfu_endpoint,
    }
    response = http_json("POST", f"{url}/api/nodes/join", body)
    if not response:
        raise ControllerError(f"{url}: empty join response")
    node = response.get("node")
    if not isinstance(node, dict):
        raise ControllerError(f"{url}: join response missing node")
    node_id = node.get("nodeId")
    node_secret = response.get("nodeSecret")
    authority_node_id = response.get("authorityNodeId")
    if not all(isinstance(v, str) and v for v in (node_id, node_secret, authority_node_id)):
        raise ControllerError(f"{url}: incomplete join response")

    pairing = {
        "authorityUrl": url,
        "authorityNodeId": authority_node_id,
        "nodeId": node_id,
        "nodeSecret": node_secret,
        "displayName": label,
    }
    store.put(url, pairing)
    log(f"{url}: paired as node {node_id}; the one-time pairingToken can now be removed")
    return pairing


def validate_config(config: dict[str, Any]) -> tuple[MediaProfile, list[dict[str, Any]]]:
    profile = MediaProfile(config)
    authorities = config.get("authorities")
    if not isinstance(authorities, list) or not authorities:
        raise ControllerError("config must include a non-empty authorities array")
    normalized: list[dict[str, Any]] = []
    seen: set[str] = set()
    for index, entry in enumerate(authorities):
        if not isinstance(entry, dict):
            raise ControllerError(f"authorities[{index}] must be an object")
        url = normalize_base_url(require_string(entry, "url"))
        if url in seen:
            raise ControllerError(f"duplicate Authority URL: {url}")
        seen.add(url)
        copy = dict(entry)
        copy["url"] = url
        normalized.append(copy)
    return profile, normalized


def warn_shared_communities(store: PairingStore) -> None:
    """Name pairings already saved with one community. Both keep being served."""
    for first, second in store.shared_tenants():
        log(f"pairings.json: {first} and {second} are saved with the same community, so each can "
            "act in the other's rooms. See docs/deployment/SHARED_MEDIA_NODE_SETUP.md, section 4a")


def keep_owner(path: Path, before: os.stat_result) -> None:
    """Give a rewritten file back to the user and group that owned it.

    The write replaces the file. After a run as root the private file would
    belong to root, and the node could not start for any community.
    """
    now = path.stat()
    if (now.st_uid, now.st_gid) != (before.st_uid, before.st_gid):
        os.chown(path, before.st_uid, before.st_gid)


def clear_community(path: Path, authority: str) -> int:
    """--clear-community: forget which community one pairing serves, then exit."""
    try:
        url = normalize_base_url(authority)
        if not path.exists():
            raise ControllerError(f"no pairing state at {path}")
        before = path.stat()
        cleared = PairingStore(path).clear_tenant(url)
    except ControllerError as exc:
        log(str(exc))
        return 2
    except OSError as exc:
        log(f"could not write {path}: {type(exc).__name__}; nothing was changed")
        return 1
    if not cleared:
        log(f"{url}: no community was saved; nothing to clear")
        return 0
    try:
        keep_owner(path, before)
    except OSError as exc:
        log(f"{url}: community cleared, but the owner of {path} changed and could not be set back "
            f"({type(exc).__name__}). The node may not be able to read the file; correct its owner "
            "before you start the node")
        return 1
    log(f"{url}: community cleared; its next job decides it again. Start the node now")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="Run one Wabi Media Node for many Authorities")
    parser.add_argument("--config", default="wabi.media-node.json", help="media-node JSON config")
    parser.add_argument(
        "--state-dir",
        default="data/wabi-media-node",
        help="private local state directory (default: data/wabi-media-node)",
    )
    parser.add_argument("--check", action="store_true", help="validate config and exit")
    parser.add_argument(
        "--clear-community",
        metavar="AUTHORITY_URL",
        help="with the node stopped: forget which community this Authority's pairing serves, then exit",
    )
    args = parser.parse_args()

    if args.clear_community is not None:
        return clear_community(Path(args.state_dir) / "pairings.json", args.clear_community)

    try:
        config = load_json(Path(args.config))
        profile, authorities = validate_config(config)
    except ControllerError as exc:
        log(str(exc))
        return 2

    if args.check:
        token_state = "ready" if (profile.livekit_api_key and profile.livekit_api_secret) else "not configured"
        log(
            f"config valid: provider={profile.provider} endpoint={profile.sfu_endpoint} "
            f"authorities={len(authorities)} token-signing={token_state}"
        )
        return 0

    try:
        profile.ensure_token_signing_ready()
    except ControllerError as exc:
        log(str(exc))
        return 2

    state_dir = Path(args.state_dir)
    try:
        store = PairingStore(state_dir / "pairings.json")
    except ControllerError as exc:
        log(str(exc))
        return 2
    if not store.path.exists():
        atomic_write_private_json(store.path, store.data)
    warn_shared_communities(store)

    pairings: list[tuple[dict[str, Any], dict[str, Any]]] = []
    for authority in authorities:
        try:
            pairing = pair_authority(authority, profile, store)
        except ControllerError as exc:
            log(str(exc))
            continue
        if pairing:
            pairings.append((authority, pairing))

    if not pairings:
        log("no usable Authority pairings; nothing to serve")
        return 1

    stop = threading.Event()

    def request_stop(_signum: int, _frame: Any) -> None:
        stop.set()

    signal.signal(signal.SIGINT, request_stop)
    signal.signal(signal.SIGTERM, request_stop)

    threads: list[threading.Thread] = []
    for authority, pairing in pairings:
        session = AuthoritySession(authority, pairing, profile, stop, store)
        thread = threading.Thread(
            target=session.run,
            name=f"wabi-media-{session.node_id}",
            daemon=True,
        )
        thread.start()
        threads.append(thread)

    log(
        f"serving {len(threads)} independent Wabi Authorities through "
        f"{profile.provider} at {profile.sfu_endpoint}"
    )
    try:
        while not stop.wait(1.0):
            if not any(thread.is_alive() for thread in threads):
                log("all Authority sessions stopped")
                return 1
    finally:
        stop.set()
        for thread in threads:
            thread.join(timeout=5)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
