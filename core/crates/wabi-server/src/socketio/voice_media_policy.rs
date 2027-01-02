// Transport-neutral channel media gates used by relay/SFU policy enforcement.
// This file is include!d into socketio_impl's flat module, so sibling types
// such as VoiceParticipant and serde_json::Value are already in scope.

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum VoiceMediaSource {
    Microphone,
    Camera,
    ScreenAudio,
    ScreenVideo,
}

fn classify_voice_media_envelope(data: &Value) -> Option<VoiceMediaSource> {
    let kind = data.get("kind").and_then(Value::as_str).unwrap_or("audio");
    let source = data.get("source").and_then(Value::as_str);
    match (kind, source) {
        ("audio", Some("screen")) => Some(VoiceMediaSource::ScreenAudio),
        ("audio", _) => Some(VoiceMediaSource::Microphone),
        ("video", Some("screen")) => Some(VoiceMediaSource::ScreenVideo),
        ("video", _) => Some(VoiceMediaSource::Camera),
        _ => None,
    }
}

/// Server-authoritative publication rule for community voice relays.
///
/// - A policy/listener admission publishes nothing by default.
/// - TeamSpeak-style `all-listening` is a deliberate user action and may send
///   microphone audio to secondary listening channels, but never camera/screen.
/// - `participant.is_muted` here is the self-mute or start-muted state, which
///   stops only the microphone; sharing system audio while mic-muted is valid
///   and matches LiveKit's source-specific grant model.
/// - A server (moderator) mute is refused earlier, for every source, in
///   `on_wabidb_media`, matching LiveKit's empty grant for a server-muted
///   member; the peer screen-share path refuses it in `start-screen-share`
///   and `webrtc-offer`.
fn voice_media_publish_allowed(participant: &VoiceParticipant, data: &Value) -> bool {
    let Some(source) = classify_voice_media_envelope(data) else { return false; };
    if participant.is_listening_only {
        return participant.transmit_mode == "all-listening"
            && source == VoiceMediaSource::Microphone
            && !participant.is_muted;
    }
    match source {
        VoiceMediaSource::Microphone => !participant.is_muted,
        VoiceMediaSource::Camera | VoiceMediaSource::ScreenAudio | VoiceMediaSource::ScreenVideo => true,
    }
}

/// Effective deafen is a receive-side AUDIO gate. Video may continue so a user
/// can deafen voice while watching a camera/screen. LiveKit currently has a
/// stronger all-subscriptions server-deafen grant; the relay deliberately keeps
/// this helper source-specific so the transport contract can converge later.
fn voice_media_receive_allowed(participant: &VoiceParticipant, data: &Value) -> bool {
    match classify_voice_media_envelope(data) {
        Some(VoiceMediaSource::Microphone | VoiceMediaSource::ScreenAudio) => !participant.is_deafened,
        Some(VoiceMediaSource::Camera | VoiceMediaSource::ScreenVideo) => true,
        None => false,
    }
}

/// What a listener can do without (`wabidb-pictures`): the words of the protocol,
/// in the order of the answer. A voice is not among them.
const CAN_BE_LEFT_OUT: [(&str, VoiceMediaSource); 3] = [
    ("camera", VoiceMediaSource::Camera),
    ("screen", VoiceMediaSource::ScreenVideo),
    ("screen-sound", VoiceMediaSource::ScreenAudio),
];

/// Which of these a packet is, if any. An empty payload never is: that is how the
/// app says things such as "the camera is off".
fn optional_media(data: &Value) -> Option<VoiceMediaSource> {
    let text = |field: &str| data.get(field).and_then(Value::as_str);
    if text("payload").is_none_or(str::is_empty) { return None; }
    match (text("kind") == Some("video"), text("source") == Some("screen")) {
        (true, true) => Some(VoiceMediaSource::ScreenVideo),
        (true, false) => Some(VoiceMediaSource::Camera),
        (false, true) => Some(VoiceMediaSource::ScreenAudio),
        (false, false) => None,
    }
}

/// What one connection does without, per session. Only connections in the media room
/// of a session are sent anything, and `on_join_wabidb_call`, the one way in, starts
/// with everything: so nothing has to be cleared where a connection leaves.
#[derive(Clone, Default)]
struct MediaLeftOut(Arc<std::sync::Mutex<HashMap<String, Vec<VoiceMediaSource>>>>);

fn in_media_room(socket: &SocketRef, session_id: &str) -> bool {
    socket.rooms().iter().any(|room| room.strip_prefix("wabidb-call-") == Some(session_id))
}

/// Returns what was left out until now, or `None` outside the media room of that session.
fn set_media_left_out(socket: &SocketRef, session_id: &str, parts: Vec<VoiceMediaSource>) -> Option<Vec<VoiceMediaSource>> {
    let left_out = socket.extensions.get::<MediaLeftOut>()?;
    let mut sessions = left_out.0.lock().expect("media left out lock");
    sessions.retain(|session, _| in_media_room(socket, session));
    in_media_room(socket, session_id).then(|| sessions.insert(session_id.to_owned(), parts).unwrap_or_default())
}

fn is_media_left_out(socket: &SocketRef, session_id: &str, part: VoiceMediaSource) -> bool {
    socket.extensions.get::<MediaLeftOut>().is_some_and(|left_out|
        left_out.0.lock().expect("media left out lock").get(session_id).is_some_and(|parts| parts.contains(&part)))
}

#[cfg(test)]
mod voice_media_policy_tests {
    use super::*;

    fn member() -> VoiceParticipant {
        VoiceParticipant {
            socket_id: "sock-a".into(), stable_id: "user-1".into(), username: "u".into(),
            color: "#fff".into(), is_muted: false, is_deafened: false,
            transmit_mode: "primary".into(), is_listening_only: false, profile_picture: None, lock: Value::Null,
        }
    }

    fn mic() -> Value { json!({"kind":"audio", "payload":"x"}) }
    fn screen_audio() -> Value { json!({"kind":"audio", "source":"screen", "payload":"x"}) }
    fn camera() -> Value { json!({"kind":"video", "source":"camera", "payload":"x"}) }
    fn screen_video() -> Value { json!({"kind":"video", "source":"screen", "payload":"x"}) }

    #[test]
    fn muted_member_cannot_publish_microphone_but_can_share() {
        let mut p = member();
        p.is_muted = true;
        assert!(!voice_media_publish_allowed(&p, &mic()));
        assert!(voice_media_publish_allowed(&p, &screen_audio()));
        assert!(voice_media_publish_allowed(&p, &camera()));
        assert!(voice_media_publish_allowed(&p, &screen_video()));
    }

    #[test]
    fn listen_only_is_receive_only_unless_all_listening_mic_was_explicitly_enabled() {
        let mut p = member();
        p.is_listening_only = true;
        p.transmit_mode = "listening".into();
        assert!(!voice_media_publish_allowed(&p, &mic()));
        assert!(!voice_media_publish_allowed(&p, &camera()));
        assert!(!voice_media_publish_allowed(&p, &screen_video()));
        p.transmit_mode = "all-listening".into();
        assert!(voice_media_publish_allowed(&p, &mic()));
        assert!(!voice_media_publish_allowed(&p, &screen_audio()));
        assert!(!voice_media_publish_allowed(&p, &camera()));
        assert!(!voice_media_publish_allowed(&p, &screen_video()));
        p.is_muted = true;
        assert!(!voice_media_publish_allowed(&p, &mic()));
    }

    #[test]
    fn deafen_blocks_relay_audio_without_hiding_video() {
        let mut p = member();
        p.is_deafened = true;
        assert!(!voice_media_receive_allowed(&p, &mic()));
        assert!(!voice_media_receive_allowed(&p, &screen_audio()));
        assert!(voice_media_receive_allowed(&p, &camera()));
        assert!(voice_media_receive_allowed(&p, &screen_video()));
    }

    #[test]
    fn unknown_envelopes_fail_closed() {
        let p = member();
        let unknown = json!({"kind":"data", "payload":"x"});
        assert!(!voice_media_publish_allowed(&p, &unknown));
        assert!(!voice_media_receive_allowed(&p, &unknown));
    }

    #[test]
    fn only_pictures_and_screen_sound_can_be_left_out() {
        assert_eq!(optional_media(&mic()), None);
        assert_eq!(optional_media(&camera()), Some(VoiceMediaSource::Camera));
        assert_eq!(optional_media(&json!({"kind":"video", "payload":"x"})), Some(VoiceMediaSource::Camera));
        assert_eq!(optional_media(&screen_video()), Some(VoiceMediaSource::ScreenVideo));
        assert_eq!(optional_media(&screen_audio()), Some(VoiceMediaSource::ScreenAudio));
        // Without a payload it is a word, not a picture or a sound.
        for mut word in [camera(), screen_video(), screen_audio()] {
            word["payload"] = json!("");
            assert_eq!(optional_media(&word), None, "{word}");
            word.as_object_mut().unwrap().remove("payload");
            assert_eq!(optional_media(&word), None, "{word}");
        }
    }
}
