use wabi_core::{
    ChannelType, ChannelView, ConversationUserSummary, DirectMessageChannelEvent,
    GroupAvatarUpdatedEvent, GroupCreatedEvent, GroupMemberAddedEvent, GroupMemberRemovedEvent,
    MessageRetentionDuration, UserLeftEvent, UserStatus, UserView, UsernameFont, VoiceBitrateMode,
    VoiceEntryMode,
};

#[test]
fn user_view_serializes_current_public_user_shape() {
    let user = UserView {
        id: "user-7".to_owned(),
        username: "Iyoku".to_owned(),
        color: "#abcdef".to_owned(),
        status: UserStatus::Offline,
        handle: Some("iyoku".to_owned()),
        profile_picture: Some("/profile.png".to_owned()),
        bio: None,
        joined_at: Some(123),
        db_user_id: Some(7),
        roles: Some(vec!["owner".to_owned()]),
        highest_role: Some("owner".to_owned()),
        role_color: Some("#ff00aa".to_owned()),
        username_font: Some(UsernameFont {
            design: None,
            preset: None,
            family: Some("Atkinson".to_owned()),
            size: Some("16px".to_owned()),
            weight: Some("700".to_owned()),
            style: Some("italic".to_owned()),
        }),
        is_registered: Some(true),
    };

    let value = serde_json::to_value(user).unwrap();

    assert_eq!(
        value,
        serde_json::json!({
            "id": "user-7",
            "username": "Iyoku",
            "color": "#abcdef",
            "status": "offline",
            "handle": "iyoku",
            "profilePicture": "/profile.png",
            "joinedAt": 123,
            "dbUserId": 7,
            "roles": ["owner"],
            "highestRole": "owner",
            "roleColor": "#ff00aa",
            "usernameFont": {
                "family": "Atkinson",
                "size": "16px",
                "weight": "700",
                "style": "italic"
            },
            "isRegistered": true
        })
    );
}

#[test]
fn username_font_preset_is_optional_and_wire_visible_when_selected() {
    let style = UsernameFont {
        design: None,
        preset: Some("ocean".to_owned()),
        family: None,
        size: None,
        weight: None,
        style: None,
    };
    assert_eq!(
        serde_json::to_value(&style).unwrap(),
        serde_json::json!({ "preset": "ocean" })
    );
}

#[test]
fn editable_name_design_is_optional_complete_and_bounded() {
    let legacy: UsernameFont =
        serde_json::from_value(serde_json::json!({ "family": "Arial" })).unwrap();
    assert!(legacy.design.is_none());
    let design = serde_json::json!({
        "effect": "shimmer", "color": "#abcdef", "color2": "#123456", "angle": 120.5,
        "glow": 6.5, "animationSeconds": 8, "plate": "outline", "plateColor": "#010203",
        "plateColor2": "#040506", "plateOpacity": 0.4,
    });
    let font: UsernameFont =
        serde_json::from_value(serde_json::json!({ "design": design })).unwrap();
    font.design.as_ref().unwrap().validate().unwrap();
    assert_eq!(
        serde_json::to_value(font).unwrap(),
        serde_json::json!({ "design": design })
    );
    let mut too_fast = design.clone();
    too_fast["animationSeconds"] = serde_json::json!(0.2);
    let invalid: wabi_core::NameStyleDesign = serde_json::from_value(too_fast).unwrap();
    assert!(invalid.validate().unwrap_err().contains("animationSeconds"));
    let mut incomplete = design.clone();
    incomplete.as_object_mut().unwrap().remove("plateOpacity");
    assert!(serde_json::from_value::<wabi_core::NameStyleDesign>(incomplete).is_err());
    let mut unknown = design;
    unknown["css"] = serde_json::json!("position:fixed");
    assert!(serde_json::from_value::<wabi_core::NameStyleDesign>(unknown).is_err());
}

#[test]
fn direct_message_channel_event_serializes_current_dm_payload_shape() {
    let event = DirectMessageChannelEvent {
        channel_id: "dm-user-1-user-2".to_owned(),
        other_user: ConversationUserSummary {
            id: "user-2".to_owned(),
            username: "Iyoku".to_owned(),
            color: "#888888".to_owned(),
            status: UserStatus::Offline,
            profile_picture: None,
            db_user_id: Some(2),
        },
        channel: Some(ChannelView {
            id: "dm-user-1-user-2".to_owned(),
            name: "Ronin, Iyoku".to_owned(),
            created_at: 123,
            channel_type: Some(ChannelType::Dm),
            description: None,
            watch_queue_enabled: None,
            min_role: None,
            is_breakout: None,
            breakout_index: None,
            members: Some(vec!["user-1".to_owned(), "user-2".to_owned()]),
            avatar: None,
            parent_channel_id: None,
            parent_message_id: None,
            thread_archived: None,
            thread_locked: None,
            thread_auto_archive_minutes: None,
            thread_last_activity_at: None,
            auto_delete_after: Some(MessageRetentionDuration::TwentyFourHours),
            is_temporary: None,
            persist_messages: Some(true),
            pinned_by: None,
            voice_settings: None,
            topic: None,
        }),
    };

    assert_eq!(
        serde_json::to_value(event).unwrap(),
        serde_json::json!({
            "channelId": "dm-user-1-user-2",
            "otherUser": {
                "id": "user-2",
                "username": "Iyoku",
                "color": "#888888",
                "status": "offline",
                "dbUserId": 2
            },
            "channel": {
                "id": "dm-user-1-user-2",
                "name": "Ronin, Iyoku",
                "createdAt": 123,
                "type": "dm",
                "members": ["user-1", "user-2"],
                "autoDeleteAfter": "24h",
                "persistMessages": true
            }
        })
    );
}

#[test]
fn group_events_serialize_current_socket_payload_shapes() {
    let created = GroupCreatedEvent {
        id: "group-1".to_owned(),
        name: "Core".to_owned(),
        created_at: 456,
        channel_type: ChannelType::Group,
        members: vec!["user-1".to_owned(), "user-2".to_owned()],
        member_users: vec![ConversationUserSummary {
            id: "user-2".to_owned(),
            username: "Iyoku".to_owned(),
            color: "#888888".to_owned(),
            status: UserStatus::Offline,
            profile_picture: None,
            db_user_id: Some(2),
        }],
        auto_delete_after: Some(MessageRetentionDuration::TwentyFourHours),
        persist_messages: Some(true),
        avatar: None,
    };
    let added = GroupMemberAddedEvent {
        channel_id: "group-1".to_owned(),
        user_id: Some("user-2".to_owned()),
        user: Some(ConversationUserSummary {
            id: "user-2".to_owned(),
            username: "Iyoku".to_owned(),
            color: "#888888".to_owned(),
            status: UserStatus::Offline,
            profile_picture: None,
            db_user_id: Some(2),
        }),
    };
    let removed = GroupMemberRemovedEvent {
        channel_id: "group-1".to_owned(),
        user_id: "user-2".to_owned(),
    };
    let avatar = GroupAvatarUpdatedEvent {
        channel_id: "group-1".to_owned(),
        avatar: None,
    };

    assert_eq!(
        serde_json::to_value(created).unwrap(),
        serde_json::json!({
            "id": "group-1",
            "name": "Core",
            "createdAt": 456,
            "type": "group",
            "members": ["user-1", "user-2"],
            "memberUsers": [{
                "id": "user-2",
                "username": "Iyoku",
                "color": "#888888",
                "status": "offline",
                "dbUserId": 2
            }],
            "autoDeleteAfter": "24h",
            "persistMessages": true
        })
    );
    assert_eq!(
        serde_json::to_value(added).unwrap(),
        serde_json::json!({
            "channelId": "group-1",
            "userId": "user-2",
            "user": {
                "id": "user-2",
                "username": "Iyoku",
                "color": "#888888",
                "status": "offline",
                "dbUserId": 2
            }
        })
    );
    assert_eq!(
        serde_json::to_value(removed).unwrap(),
        serde_json::json!({
            "channelId": "group-1",
            "userId": "user-2"
        })
    );
    assert_eq!(
        serde_json::to_value(avatar).unwrap(),
        serde_json::json!({
            "channelId": "group-1"
        })
    );
}

#[test]
fn user_left_event_serializes_current_disconnect_payload_shape() {
    let event = UserLeftEvent {
        id: "user-7".to_owned(),
        username: "Ronin".to_owned(),
        db_user_id: Some(7),
        joined_at: Some(123),
    };

    assert_eq!(
        serde_json::to_value(event).unwrap(),
        serde_json::json!({
            "id": "user-7",
            "username": "Ronin",
            "dbUserId": 7,
            "joinedAt": 123
        })
    );
}

#[test]
fn serde_strings_match_current_workspace_contract() {
    assert_eq!(
        serde_json::to_string(&UserStatus::Busy).unwrap(),
        "\"busy\""
    );
    assert_eq!(
        serde_json::from_str::<UserStatus>("\"offline\"").unwrap(),
        UserStatus::Offline
    );
    assert_eq!(
        serde_json::to_string(&VoiceBitrateMode::High).unwrap(),
        "\"high\""
    );
    assert_eq!(
        serde_json::from_str::<VoiceBitrateMode>("\"auto\"").unwrap(),
        VoiceBitrateMode::Auto
    );
    assert_eq!(
        serde_json::to_string(&VoiceEntryMode::ListenOnly).unwrap(),
        "\"listen_only\""
    );
}
