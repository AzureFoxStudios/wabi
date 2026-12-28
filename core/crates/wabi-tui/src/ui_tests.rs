//! Screens drawn into a test terminal and read back as text.

use super::*;
use crate::api::ChannelPrivacy;
use crate::app::tests::{signed_in_app, CONFIG_DIR_LOCK};
use crate::app::{LorePreview, RegisteredUser, ServerStats, User};
use crossterm::event::{KeyCode, KeyModifiers, MouseButton, MouseEvent, MouseEventKind};
use ratatui::{backend::TestBackend, buffer::Buffer, Terminal};

fn draw(app: &App, width: u16, height: u16) -> Buffer {
    let mut terminal = Terminal::new(TestBackend::new(width, height)).expect("terminal");
    terminal.draw(|frame| render(frame, app)).expect("draw");
    terminal.backend().buffer().clone()
}

fn rows(buffer: &Buffer) -> Vec<String> {
    let area = buffer.area;
    (0..area.height)
        .map(|y| {
            (0..area.width)
                .map(|x| buffer[(x, y)].symbol())
                .collect::<String>()
                .trim_end()
                .to_string()
        })
        .collect()
}

fn text(app: &App, width: u16, height: u16) -> String {
    rows(&draw(app, width, height)).join("\n")
}

fn channel(id: &str, name: &str, kind: ChannelKind) -> Channel {
    Channel {
        id: id.into(),
        name: name.into(),
        channel_type: format!("{kind:?}").to_lowercase(),
        kind,
        description: None,
        position: 0,
        parent_id: None,
    }
}

fn message(n: i64, sender: &str, text: &str, timestamp: i64) -> Message {
    Message {
        id: format!("m{n}"),
        channel_id: "ch_1".into(),
        sender_id: sender.len() as i64,
        sender_name: sender.into(),
        text: text.into(),
        timestamp,
        message_type: "text".into(),
        encrypted: false,
        failed: false,
        file_names: Vec::new(),
    }
}

/// Messages a minute old belong to two different days when a test runs at midnight.
fn noon_today() -> i64 {
    let noon = Local::now().date_naive().and_hms_opt(12, 0, 0).expect("noon");
    let noon = noon.and_local_timezone(Local).earliest().expect("noon exists");
    noon.timestamp_millis()
}

/// A signed-in app with a channel, some messages and people.
async fn sample(tag: &str) -> App {
    let (mut app, _) = signed_in_app(tag).await;
    app.user = Some(User {
        id: 1,
        username: "mira".into(),
        handle: None,
        highest_role: Some("owner".into()),
    });
    app.channels = vec![
        channel("ch_1", "general", ChannelKind::Text),
        channel("ch_2", "studio", ChannelKind::Voice),
        channel("ch_3", "field-notes", ChannelKind::Text),
    ];
    app.active_channel = Some("ch_1".into());
    let now = noon_today();
    app.messages.insert(
        "ch_1".into(),
        vec![
            message(1, "theo", "The kiln opens at nine.", now - 60_000),
            message(2, "theo", "Bring gloves.", now - 50_000),
            message(3, "nora", "On my way.", now - 40_000),
        ],
    );
    app.users = (1..=40)
        .map(|id| RegisteredUser {
            user_id: id,
            username: format!("person-{id}"),
            profile_picture: None,
            color: "#8fbb7a".into(),
        })
        .collect();
    app
}

macro_rules! screen_test {
    ($(#[$meta:meta])* $name:ident, |$app:ident| $body:block) => {
        $(#[$meta])*
        #[tokio::test]
        async fn $name() {
            let _g = CONFIG_DIR_LOCK.lock().unwrap_or_else(|e| e.into_inner());
            #[allow(unused_mut)]
            let mut $app = sample(stringify!($name)).await;
            $body
        }
    };
}

// ── What the old screens got wrong ──────────────────────────────────────────

screen_test!(
    the_newest_message_is_on_screen_even_after_long_ones,
    |app| {
        let long = "All the glazes on the second shelf are mixed and labelled. ".repeat(12);
        let now = noon_today();
        let list = app.messages.get_mut("ch_1").expect("channel");
        list.extend((10..20).map(|n| message(n, "theo", &long, now - 30_000)));
        list.push(message(99, "nora", "NEWEST", now));
        for (w, h) in [(80, 24), (120, 40), (60, 20)] {
            app.focus = FocusPane::Center;
            assert!(
                text(&app, w, h).contains("NEWEST"),
                "{w}×{h} hides the newest message"
            );
        }
    }
);

#[tokio::test]
async fn times_are_in_the_readers_own_time_zone() {
    let _g = CONFIG_DIR_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    // Half an hour off every whole-hour zone, so UTC can never look right by luck. Set before the
    // first clock reading of this test's thread: chrono remembers the zone per thread.
    std::env::set_var("TZ", "Asia/Kolkata");
    let mut app = sample("time-zone").await;
    app.messages.insert(
        "ch_1".into(),
        vec![message(1, "theo", "hello", 1_760_000_000_000)],
    );
    app.focus = FocusPane::Center;
    let screen = text(&app, 100, 30);
    std::env::remove_var("TZ");
    // 08:53 UTC
    assert!(screen.contains("14:23"), "{screen}");
}

screen_test!(help_fits_an_ordinary_terminal, |app| {
    app.show_help = true;
    let screen = text(&app, 80, 24).to_lowercase();
    for needed in ["quit", "sign out", ":eink", ":lore import", "lockout"] {
        assert!(
            screen.contains(needed),
            "help at 80×24 cuts off {needed:?}:\n{screen}"
        );
    }
});

screen_test!(
    every_line_of_help_can_be_reached_in_a_small_terminal,
    |app| {
        app.show_help = true;
        for (w, h) in [(79, 23), (56, 22), (34, 12)] {
            let mut seen = String::new();
            for scroll in 0..=help_end(w, h) {
                app.help_scroll = scroll;
                seen += &text(&app, w, h);
            }
            for needed in ["j k", "sign out", ":eink", ":lore import", "placeholders"] {
                assert!(seen.contains(needed), "{w}×{h} never shows {needed:?}");
            }
        }
    }
);

screen_test!(the_selected_person_is_always_on_screen, |app| {
    app.screen = Screen::Users;
    app.selected_user = 37;
    let screen = rows(&draw(&app, 100, 24));
    let in_list = screen
        .iter()
        .any(|r| r.chars().take(38).collect::<String>().contains("person-38"));
    assert!(in_list, "{}", screen.join("\n"));
});

screen_test!(long_log_lines_wrap_and_the_latest_shows, |app| {
    app.screen = Screen::Logs;
    for n in 0..60 {
        app.log(format!("entry {n} {}", "word ".repeat(30)));
    }
    app.log(format!("{} THE-END", "word ".repeat(40)));
    assert!(text(&app, 80, 24).contains("THE-END"));
});

screen_test!(the_password_mask_counts_letters, |app| {
    app.mode = AppMode::Login;
    app.login_field = 1;
    app.login_password = "åäö€".into();
    let screen = text(&app, 80, 24);
    assert!(!screen.contains("åäö"), "the password must never be drawn");
    assert_eq!(screen.matches(['•', '*']).count(), 4, "{screen}");
});

// ── The conversation ────────────────────────────────────────────────────────

screen_test!(one_person_talking_gets_one_name_line, |app| {
    app.focus = FocusPane::Center;
    let screen = text(&app, 100, 30);
    assert_eq!(screen.matches("theo").count(), 1, "{screen}");
    assert_eq!(screen.matches("nora").count(), 1);
    assert!(screen.contains("─ Today ─"), "{screen}");
    assert!(screen.find("kiln") < screen.find("gloves"));
});

#[test]
fn a_pause_or_a_new_day_starts_a_new_block() {
    let day = 24 * 60 * 60_000;
    let now = 1_760_000_000_000;
    let list = vec![
        message(1, "theo", "a", now - day),
        message(2, "theo", "b", now),
        message(3, "theo", "c", now + GROUP_MS + 1),
    ];
    let (lines, _) = stream_lines(&list, (60, 50), 0, None);
    let drawn: Vec<String> = lines
        .iter()
        .map(|l| l.spans.iter().map(|s| s.content.as_ref()).collect())
        .collect();
    assert_eq!(
        drawn.iter().filter(|l| l.starts_with("theo")).count(),
        3,
        "{drawn:#?}"
    );
    assert_eq!(
        drawn.iter().filter(|l| l.starts_with('─')).count(),
        2,
        "{drawn:#?}"
    );
}

screen_test!(private_text_and_failed_sends_stay_marked, |app| {
    let now = noon_today();
    let mut cipher = message(5, "theo", "wabi-e2ee-v1:SECRETBYTES", now);
    cipher.encrypted = true;
    let mut failed = message(6, "mira", "did this go out", now);
    failed.failed = true;
    app.messages
        .get_mut("ch_1")
        .expect("channel")
        .extend([cipher, failed]);
    app.channel_privacy = Some(ChannelPrivacy {
        retention: "30d".into(),
        confidentiality: "server_readable".into(),
        e2ee: false,
        private_conversation: false,
    });
    let screen = text(&app, 140, 40);
    assert!(!screen.contains("SECRETBYTES"));
    assert!(screen.contains("[encrypted message"));
    assert!(screen.contains("[not sent] did this go out"));
    assert!(
        screen.contains("30d") && screen.contains("server-readable"),
        "{screen}"
    );
    assert!(
        !screen.contains("E2EE"),
        "a readable channel must not look encrypted"
    );
});

#[test]
fn bold_code_and_quotes_lose_their_marks_and_lone_marks_stay() {
    let read = |text: &str, cells: usize| -> Vec<String> {
        body_lines(text, cells, fg(p().text), None)
            .iter()
            .map(|l| l.spans.iter().map(|s| s.content.as_ref()).collect())
            .collect()
    };
    assert_eq!(
        read("a **guide** and `code **x**`", 60),
        ["a guide and code **x**"]
    );
    assert_eq!(read("2 ** 3 and a ` tick", 60), ["2 ** 3 and a ` tick"]);
    assert_eq!(read("> kept\nplain", 60), ["▏ kept", "plain"]);
    let bold = body_lines("**one two three**", 9, fg(p().text), None);
    assert!(bold.len() > 1);
    for line in &bold {
        let words = line.spans.iter().filter(|s| !s.content.trim().is_empty());
        assert!(
            words.clone().count() > 0
                && words
                    .clone()
                    .all(|s| s.style.add_modifier.contains(Modifier::BOLD))
        );
    }
}

screen_test!(control_codes_in_a_message_never_reach_the_terminal, |app| {
    let now = noon_today();
    app.messages.insert(
        "ch_1".into(),
        vec![message(1, "th\x1b[31meo", "hi\x1b]0;owned\x07 there", now)],
    );
    app.channels[0].name = "gen\x1b[2Jeral".into();
    for (w, h) in [(60, 20), (140, 40)] {
        app.focus = FocusPane::Center;
        let buffer = draw(&app, w, h);
        assert!(buffer
            .content
            .iter()
            .all(|c| !c.symbol().chars().any(char::is_control)));
    }
});

screen_test!(scrolled_up_says_how_many_are_below, |app| {
    app.focus = FocusPane::Center;
    app.msg_scroll = 1;
    let screen = text(&app, 100, 30);
    assert!(
        screen.contains("On my way.") && !screen.contains("below"),
        "all of it fits: {screen}"
    );
    let now = noon_today();
    let list = app.messages.get_mut("ch_1").expect("channel");
    list.splice(0..0, (10..50).map(|n| message(n, "theo", "Earlier.", now - 70_000)));
    let screen = text(&app, 100, 30);
    assert!(screen.contains("1 newer message below"), "{screen}");
    assert!(!screen.contains("On my way."));
});

screen_test!(a_channel_this_app_cannot_draw_says_where_it_works, |app| {
    app.active_channel = Some("ch_2".into());
    app.focus = FocusPane::Center;
    assert!(text(&app, 100, 30).contains("Live audio runs in the web and desktop apps."));
});

// ── Layout ──────────────────────────────────────────────────────────────────

screen_test!(every_screen_and_dialog_draws_at_every_size, |app| {
    app.stats = Some(ServerStats {
        total_users: 12,
        open_reports: 2,
        channels_by_kind: vec![("text".into(), 9), ("voice".into(), 1)],
        ..Default::default()
    });
    app.lore_preview = Some(LorePreview {
        path: "src/main.rs".into(),
        lines: vec!["fn main() {}".into(); 300],
        scroll: 290,
    });
    app.channels
        .push(channel("ch_9", "atlas", ChannelKind::Lore));
    app.input = "a fairly long draft message ".repeat(9);
    let modes = [
        AppMode::Normal,
        AppMode::Input,
        AppMode::Login,
        AppMode::LoginLoading,
        AppMode::ServerSetup,
        AppMode::Command,
        AppMode::Prompt,
        AppMode::Help,
    ];
    for screen in [
        Screen::Chat,
        Screen::Users,
        Screen::Server,
        Screen::Logs,
        Screen::Lore,
    ] {
        for mode in modes {
            for focus in [FocusPane::Left, FocusPane::Center, FocusPane::Right] {
                (app.screen, app.mode, app.focus) = (screen, mode, focus);
                app.error =
                    (focus == FocusPane::Right).then(|| "Something long went wrong. ".repeat(20));
                for (w, h) in [
                    (1, 1),
                    (20, 5),
                    (32, 10),
                    (40, 12),
                    (71, 18),
                    (72, 20),
                    (80, 24),
                    (119, 30),
                    (120, 40),
                    (220, 60),
                ] {
                    draw(&app, w, h);
                }
            }
        }
    }
});

screen_test!(the_current_tab_is_marked_on_the_rule, |app| {
    for (screen, label) in [
        (Screen::Chat, "Chat"),
        (Screen::Users, "Users"),
        (Screen::Lore, "Lore"),
    ] {
        app.screen = screen;
        let drawn = rows(&draw(&app, 100, 30));
        let cell = |row: &str, needle: &str| row.find(needle).map(|at| row[..at].chars().count());
        assert_eq!(
            cell(&drawn[0], label),
            cell(&drawn[1], "━"),
            "{}\n{}",
            drawn[0],
            drawn[1]
        );
        assert_eq!(drawn[1].matches('━').count(), label.len());
    }
});

screen_test!(
    a_narrow_terminal_shows_one_pane_and_writing_shows_the_conversation,
    |app| {
        app.focus = FocusPane::Left;
        let list = text(&app, 60, 20);
        assert!(
            list.contains("field-notes") && !list.contains("kiln"),
            "{list}"
        );
        app.handle_key(KeyCode::Enter).expect("key");
        assert!(text(&app, 60, 20).contains("kiln"));
        app.focus = FocusPane::Left;
        app.handle_key(KeyCode::Char('i')).expect("key");
        let writing = text(&app, 60, 20);
        assert!(
            writing.contains("kiln") && writing.contains("enter send"),
            "{writing}"
        );
    }
);

screen_test!(the_role_is_not_guessed, |app| {
    app.user = Some(User {
        id: 0,
        username: "mira".into(),
        handle: None,
        highest_role: None,
    });
    let mast = rows(&draw(&app, 120, 30)).remove(0);
    assert!(mast.contains("mira") && !mast.contains("member"), "{mast}");
});

// ── Mouse, palette, paste ───────────────────────────────────────────────────

fn click(app: &mut App, needle: &str) {
    let area = Rect::new(0, 0, 100, 30);
    let screen = rows(&draw(app, area.width, area.height));
    let (y, row) = screen
        .iter()
        .enumerate()
        .find(|(_, r)| r.contains(needle))
        .expect("something to click");
    let x = row[..row.find(needle).unwrap_or(0)].chars().count();
    let event = MouseEvent {
        kind: MouseEventKind::Down(MouseButton::Left),
        column: x as u16,
        row: y as u16,
        modifiers: KeyModifiers::NONE,
    };
    app.handle_mouse(event, area);
}

screen_test!(clicks_land_on_what_is_drawn_there, |app| {
    click(&mut app, "field-notes");
    assert_eq!(app.active_channel.as_deref(), Some("ch_3"));
    click(&mut app, "Message field-notes");
    assert_eq!(app.mode, AppMode::Input);
    click(&mut app, "Users");
    assert_eq!((app.screen, app.mode), (Screen::Users, AppMode::Normal));
    click(&mut app, "person-7");
    assert_eq!(app.selected_user, 6);
    app.selected_user = 37;
    click(&mut app, "person-30");
    assert_eq!(app.selected_user, 29);
    app.show_help = true;
    click(&mut app, "Help");
    assert_eq!(app.selected_user, 29, "a dialog keeps clicks to itself");
});

screen_test!(the_palette_completes_and_runs_what_is_unmistakable, |app| {
    app.handle_key(KeyCode::Char(':')).expect("key");
    assert!(text(&app, 100, 30).contains("Jump to a channel"));
    for c in "go".chars() {
        app.handle_key(KeyCode::Char(c)).expect("key");
    }
    app.handle_key(KeyCode::Tab).expect("key");
    assert_eq!(app.command, "goto ");
    for c in "field".chars() {
        app.handle_key(KeyCode::Char(c)).expect("key");
    }
    app.handle_key(KeyCode::Tab).expect("key");
    assert_eq!(app.command, "goto field-notes");
    app.handle_key(KeyCode::Enter).expect("key");
    assert_eq!(app.active_channel.as_deref(), Some("ch_3"));

    let run = |app: &mut App, line: &str| {
        app.mode = AppMode::Command;
        app.command = line.into();
        app.handle_key(KeyCode::Enter).expect("key");
    };
    run(&mut app, "us");
    assert_eq!(app.screen, Screen::Users);
    // Two commands start with "logo…"/"logs"; one that ends the sign-in is never a guess.
    run(&mut app, "lo");
    assert!(app.error.is_some() && app.config.token.is_some());
    app.clear_error();
    // Tab after typed arguments leaves them alone.
    app.mode = AppMode::Command;
    app.command = "filter pots".into();
    app.handle_key(KeyCode::Tab).expect("key");
    assert_eq!(app.command, "filter pots");
});

screen_test!(the_theme_changes_at_once_and_is_remembered, |app| {
    let before = p().bg;
    app.mode = AppMode::Command;
    app.command = "theme pap".into();
    app.handle_key(KeyCode::Enter).expect("key");
    let after = draw(&app, 100, 30)[(50, 10)].bg;
    let saved = std::fs::read_to_string(crate::config::Config::config_path()).expect("config");
    app.run_command("theme nonsense");
    let refused = app.error.take().unwrap_or_default();
    crate::theme::choose("ink");
    assert_ne!(before, after);
    assert!(saved.contains("theme = \"paper\""), "{saved}");
    assert!(refused.contains("ink") && refused.contains("eink"));
});

screen_test!(pasted_lines_wait_to_be_sent, |app| {
    let before = app.messages["ch_1"].len();
    app.handle_key(KeyCode::Char('i')).expect("key");
    app.handle_paste("one\r\ntwo");
    assert_eq!(app.input, "one\ntwo");
    assert_eq!(app.messages["ch_1"].len(), before);
    let screen = text(&app, 100, 30);
    assert!(
        screen.contains("› one") && screen.contains("  two"),
        "{screen}"
    );
});

screen_test!(a_file_preview_scrolls_and_closes, |app| {
    app.channels
        .push(channel("ch_9", "atlas", ChannelKind::Lore));
    app.screen = Screen::Lore;
    app.focus = FocusPane::Center;
    app.lore_preview = Some(LorePreview {
        path: "notes.md".into(),
        lines: (1..=90).map(|n| format!("row-{n}")).collect(),
        scroll: 0,
    });
    app.handle_key(KeyCode::PageDown).expect("key");
    let screen = text(&app, 100, 30);
    assert!(
        screen.contains("row-17") && !screen.contains("row-16 "),
        "{screen}"
    );
    app.handle_key(KeyCode::Esc).expect("key");
    assert!(app.lore_preview.is_none());
});

// ── Reading back, and what is said about who can read along ─────────────────

screen_test!(paging_back_shows_every_message_and_the_start_of_a_tall_one, |app| {
    let now = noon_today();
    let tall = (0..60).map(|n| format!("step-{n}.")).collect::<Vec<_>>().join("\n");
    let mut list: Vec<Message> = (1..=40)
        .map(|n| {
            let sender = if n % 2 == 0 { "theo" } else { "nora" };
            message(n, sender, &format!("line-{n}."), now - 60_000 + n)
        })
        .collect();
    list.insert(20, message(99, "mira", &tall, now - 60_000 + 20));
    app.messages.insert("ch_1".into(), list);
    app.focus = FocusPane::Center;
    let wanted: Vec<String> = (1..=40)
        .map(|n| format!("line-{n}."))
        .chain((0..60).map(|n| format!("step-{n}.")))
        .collect();
    for (w, h) in [(80, 24), (60, 16), (140, 40)] {
        for (key, end) in [(KeyCode::PageUp, "line-1."), (KeyCode::PageDown, "line-40.")] {
            let mut seen = text(&app, w, h);
            for _ in 0..60 {
                app.handle_key(key).expect("key");
                seen.push_str(&text(&app, w, h));
            }
            let missed: Vec<_> = wanted.iter().filter(|m| !seen.contains(*m)).collect();
            assert!(missed.is_empty(), "{w}×{h} {key:?} never shows {missed:?}");
            assert!(text(&app, w, h).contains(end), "{w}×{h} {key:?} stops before {end}");
        }
        assert_eq!(app.msg_scroll, 0);
    }
});

screen_test!(a_chat_the_server_can_read_says_so_at_every_width, |app| {
    app.focus = FocusPane::Center;
    let facts = |confidentiality: &str, e2ee: bool| ChannelPrivacy {
        retention: "30d".into(),
        confidentiality: confidentiality.into(),
        e2ee,
        private_conversation: true,
    };
    app.channels.push(channel("dm_1", "a-friend-with-a-long-name-and-then-some-more-of-it", ChannelKind::Dm));
    app.active_channel = Some("dm_1".into());
    for w in [60, 80, 119, 120, 140] {
        app.channel_privacy = Some(facts("server_readable", false));
        let screen = text(&app, w, 24);
        assert!(screen.contains("server-readable") && !screen.contains("E2EE"), "{w}: {screen}");
        // An older server names no policy; without encryption it can read along.
        app.channel_privacy = Some(facts("", false));
        assert!(text(&app, w, 24).contains("server-readable"), "{w}");
        app.channel_privacy = None;
        assert!(text(&app, w, 24).contains("privacy unknown"), "{w}");
        app.channel_privacy = Some(facts("operator_blind_e2ee", true));
        let screen = text(&app, w, 24);
        assert!(screen.contains("experimental E2EE") && !screen.contains("server-readable"), "{w}: {screen}");
        assert!(!screen.contains("operator-blind"), "{w}: that is not verified");
    }
});

#[test]
fn a_control_code_between_two_stars_is_harmless() {
    for source in ["*\u{7}*", "a *\u{1b}* b `\u{7}` c", "**one*\u{7}* two", "*\t*"] {
        for cells in [1, 2, 60] {
            let lines = body_lines(source, cells, fg(p().text), None);
            assert!(lines.iter().flat_map(|l| &l.spans).all(|s| !s.content.chars().any(char::is_control)));
        }
    }
}
