//! Every screen. Drawn the way the web app is: hairlines instead of boxes, one masthead rule with the
//! current tab marked on it, one accent, the selected row filled. Nothing here changes state; the
//! only thing it answers besides pixels is `hit`, which says what lies under a mouse click.

use chrono::{DateTime, Local, NaiveDate};
use ratatui::{
    layout::{Position, Rect},
    style::{Color, Modifier, Style},
    text::{Line, Span},
    widgets::{Block, BorderType, Clear, Paragraph},
    Frame,
};

use crate::api::ChannelKind;
use crate::app::{App, AppMode, Channel, ChannelRow, FocusPane, Message, PromptKind, Screen};
use crate::commands::suggestions;
use crate::text::{cut, fit, width, wrap};
use crate::theme::p;

/// Below this width the chat shows one pane at a time.
const NARROW: u16 = 72;
/// From this width the channel's facts stand beside the messages.
const WIDE: u16 = 120;
/// Lines of text longer than this are hard to follow across a wide terminal.
const MEASURE: usize = 96;
/// Messages by one person this close together share one name line.
const GROUP_MS: i64 = 5 * 60_000;

// ─── Small pieces ───────────────────────────────────────────────────────────

fn fg(color: Color) -> Style {
    Style::default().fg(color)
}

fn bold(color: Color) -> Style {
    fg(color).add_modifier(Modifier::BOLD)
}

fn span(text: impl Into<String>, style: Style) -> Span<'static> {
    Span::styled(text.into(), style)
}

fn line(text: impl Into<String>, color: Color) -> Line<'static> {
    Line::from(span(text, fg(color)))
}

fn put(frame: &mut Frame, area: Rect, lines: Vec<Line<'static>>) {
    let area = area.intersection(frame.area());
    frame.render_widget(Paragraph::new(lines), area);
}

fn fill(frame: &mut Frame, area: Rect, color: Color) {
    let area = area.intersection(frame.area());
    frame.render_widget(Block::default().style(Style::default().bg(color)), area);
}

fn rule(frame: &mut Frame, area: Rect) {
    let dashes = "─".repeat(area.width as usize);
    put(
        frame,
        Rect { height: 1, ..area },
        vec![line(dashes, p().line)],
    );
}

fn divider(frame: &mut Frame, x: u16, area: Rect) {
    let column = Rect {
        x,
        width: 1,
        ..area
    };
    put(
        frame,
        column,
        vec![line("│", p().line); area.height as usize],
    );
}

/// `area` without `x` cells on both sides and `top` rows above.
fn inset(area: Rect, x: u16, top: u16) -> Rect {
    Rect {
        x: area.x + x.min(area.width),
        y: area.y + top.min(area.height),
        width: area.width.saturating_sub(2 * x),
        height: area.height.saturating_sub(top),
    }
}

fn row(area: Rect, n: u16) -> Rect {
    Rect {
        y: area.y + n,
        height: u16::from(n < area.height),
        ..area
    }
}

/// `SECTION ──────────`: how the web app opens a group.
fn kicker(label: &str, cells: usize) -> Line<'static> {
    let label = cut(&label.to_uppercase(), cells.saturating_sub(2));
    let rest = cells.saturating_sub(width(&label) + 1);
    Line::from(vec![
        span(label, fg(p().faint)),
        span(format!(" {}", "─".repeat(rest)), fg(p().line)),
    ])
}

/// `label      value`, the value wrapped under itself.
fn fact(label: &str, value: &str, color: Color, cells: usize) -> Vec<Line<'static>> {
    let label_cells = if cells < 32 { 12 } else { 17 }.min(cells / 2);
    wrap(value, cells.saturating_sub(label_cells).max(1))
        .into_iter()
        .enumerate()
        .map(|(i, part)| {
            let label = if i == 0 { label } else { "" };
            Line::from(vec![
                span(
                    fit(&cut(label, label_cells.saturating_sub(1)), label_cells),
                    fg(p().mute),
                ),
                span(part, fg(color)),
            ])
        })
        .collect()
}

/// `left` and `right` pushed to the ends of a row; the left one gives way.
fn ends(left: Vec<Span<'static>>, right: Vec<Span<'static>>, cells: usize) -> Line<'static> {
    let used = |spans: &[Span]| spans.iter().map(|s| width(&s.content)).sum::<usize>();
    let room = cells.saturating_sub(used(&right));
    let mut spans = Vec::new();
    let mut taken = 0;
    for part in left {
        let text = cut(&part.content, room.saturating_sub(taken));
        taken += width(&text);
        spans.push(span(text, part.style));
    }
    spans.push(Span::raw(" ".repeat(room.saturating_sub(taken))));
    spans.extend(right);
    Line::from(spans)
}

/// The first row to draw so that `selected` stays on screen.
fn first_row(selected: usize, total: usize, height: usize) -> usize {
    (selected + 2)
        .saturating_sub(height)
        .min(total.saturating_sub(height))
}

fn plural(n: usize, one: &str) -> String {
    format!("{n} {one}{}", if n == 1 { "" } else { "s" })
}

fn human_size(bytes: u64) -> String {
    const K: f64 = 1024.0;
    match bytes as f64 {
        b if b < K => format!("{bytes} B"),
        b if b < K * K => format!("{:.1} KB", b / K),
        b if b < K * K * K => format!("{:.1} MB", b / (K * K)),
        b => format!("{:.1} GB", b / (K * K * K)),
    }
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn host(url: &str) -> &str {
    url.trim_end_matches('/')
        .rsplit("://")
        .next()
        .unwrap_or(url)
}

fn active_channel(app: &App) -> Option<&Channel> {
    app.active_channel
        .as_ref()
        .and_then(|id| app.channels.iter().find(|c| &c.id == id))
}

// ─── Where things are ───────────────────────────────────────────────────────

struct Shell {
    mast: Rect,
    rule: Rect,
    body: Rect,
    status: Rect,
}

fn shell(area: Rect) -> Shell {
    Shell {
        mast: Rect { height: 1, ..area },
        rule: Rect {
            y: area.y + 1,
            height: 1,
            ..area
        },
        body: Rect {
            y: area.y + 2,
            height: area.height.saturating_sub(3),
            ..area
        },
        status: Rect {
            y: area.y + area.height.saturating_sub(1),
            height: 1,
            ..area
        },
    }
}

fn side_width(total: u16) -> u16 {
    if total >= WIDE {
        28
    } else {
        24
    }
}

fn tabs(area: Rect) -> Vec<(Screen, u16, String)> {
    let numbered = area.width >= WIDE;
    let gap = if area.width >= 50 { 3 } else { 1 };
    let mut x = if area.width >= NARROW {
        side_width(area.width) + 3
    } else {
        7
    };
    [
        Screen::Chat,
        Screen::Users,
        Screen::Server,
        Screen::Logs,
        Screen::Lore,
    ]
    .into_iter()
    .enumerate()
    .map(|(i, screen)| {
        let label = if numbered {
            format!("{} {}", i + 1, screen.label())
        } else {
            screen.label().to_string()
        };
        let at = area.x + x;
        x += width(&label) as u16 + gap;
        (screen, at, label)
    })
    .collect()
}

#[derive(Default)]
struct Columns {
    side: Option<Rect>,
    main: Option<Rect>,
    detail: Option<Rect>,
}

fn chat_columns(app: &App, body: Rect) -> Columns {
    // Writing always shows what is being answered.
    let pane = if app.mode == AppMode::Input {
        FocusPane::Center
    } else {
        app.focus
    };
    let mut columns = Columns::default();
    if body.width < NARROW {
        match pane {
            FocusPane::Left => columns.side = Some(body),
            FocusPane::Center => columns.main = Some(body),
            FocusPane::Right => columns.detail = Some(body),
        }
        return columns;
    }
    let side = side_width(body.width);
    columns.side = Some(Rect {
        width: side,
        ..body
    });
    let rest = Rect {
        x: body.x + side + 1,
        width: body.width - side - 1,
        ..body
    };
    if body.width >= WIDE {
        let detail = 32;
        columns.main = Some(Rect {
            width: rest.width - detail - 1,
            ..rest
        });
        columns.detail = Some(Rect {
            x: rest.x + rest.width - detail,
            width: detail,
            ..rest
        });
    } else if pane == FocusPane::Right {
        columns.detail = Some(rest);
    } else {
        columns.main = Some(rest);
    }
    columns
}

/// List on the left, what is selected on the right; stacked when there is no room for both.
fn list_and_detail(body: Rect, share: u16) -> (Rect, Rect) {
    if body.width < NARROW {
        let top = body.height * 3 / 5;
        return (
            Rect {
                height: top,
                ..body
            },
            Rect {
                y: body.y + top,
                height: body.height - top,
                ..body
            },
        );
    }
    let left = body.width * share / 100;
    (
        Rect {
            width: left,
            ..body
        },
        Rect {
            x: body.x + left + 1,
            width: body.width - left - 1,
            ..body
        },
    )
}

fn split(frame: &mut Frame, body: Rect, share: u16) -> (Rect, Rect) {
    let (left, right) = list_and_detail(body, share);
    if body.width < NARROW {
        rule(frame, right);
    } else {
        divider(frame, right.x - 1, body);
    }
    (left, right)
}

enum SideRow<'a> {
    Gap,
    Header(&'a str),
    Channel(&'a Channel),
}

/// The channel list's rows from the first visible one on.
fn side_rows(app: &App, height: usize) -> Vec<SideRow<'_>> {
    let mut rows = Vec::new();
    let mut active = 0;
    for entry in app.channel_rows() {
        match entry {
            ChannelRow::Header(label) => {
                if !rows.is_empty() {
                    rows.push(SideRow::Gap);
                }
                rows.push(SideRow::Header(label));
            }
            ChannelRow::Channel(channel) => {
                if Some(&channel.id) == app.active_channel.as_ref() {
                    active = rows.len();
                }
                rows.push(SideRow::Channel(channel));
            }
        }
    }
    let first = first_row(active, rows.len(), height);
    rows.drain(..first);
    rows.truncate(height);
    rows
}

fn side_list(app: &App, side: Rect) -> Rect {
    inset(side, 0, if app.channel_filter.is_empty() { 1 } else { 2 })
}

/// What a click at a cell means.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Hit {
    Tab(Screen),
    Channel(String),
    User(usize),
    Repo(usize),
    Compose,
}

pub fn hit(app: &App, area: Rect, x: u16, y: u16) -> Option<Hit> {
    let at = Position { x, y };
    let shell = shell(area);
    if shell.mast.contains(at) || shell.rule.contains(at) {
        return tabs(area)
            .into_iter()
            .find(|(_, start, label)| x + 1 >= *start && x <= start + width(label) as u16)
            .map(|(screen, _, _)| Hit::Tab(screen));
    }
    match app.screen {
        Screen::Chat => {
            let columns = chat_columns(app, shell.body);
            if let Some(list) = columns
                .side
                .map(|side| side_list(app, side))
                .filter(|list| list.contains(at))
            {
                return match side_rows(app, list.height as usize).get((y - list.y) as usize) {
                    Some(SideRow::Channel(channel)) => Some(Hit::Channel(channel.id.clone())),
                    _ => None,
                };
            }
            let main = columns.main?;
            let last = main.y + main.height.saturating_sub(1);
            (main.contains(at) && y == last).then_some(Hit::Compose)
        }
        Screen::Users => {
            let list = inset(list_and_detail(shell.body, 40).0, 0, 2);
            let total = app.filtered_users().len();
            let index = first_row(app.selected_user, total, list.height as usize)
                + y.checked_sub(list.y)? as usize;
            (list.contains(at) && index < total).then_some(Hit::User(index))
        }
        Screen::Lore => {
            let list = inset(list_and_detail(shell.body, 32).0, 0, 2);
            let total = app.lore_channels().len();
            let first = first_row(app.lore_selected, total, list.height as usize / 2);
            let index = first + y.checked_sub(list.y)? as usize / 2;
            (list.contains(at) && index < total).then_some(Hit::Repo(index))
        }
        Screen::Server | Screen::Logs => None,
    }
}

// ─── The frame ──────────────────────────────────────────────────────────────

pub fn render(frame: &mut Frame, app: &App) {
    let area = frame.area();
    frame.render_widget(
        Block::default().style(Style::default().bg(p().bg).fg(p().text)),
        area,
    );
    if area.width < 32 || area.height < 10 {
        put(
            frame,
            area,
            vec![
                line("Make this window", p().mute),
                line("a little bigger.", p().mute),
            ],
        );
        return;
    }

    let shell = shell(area);
    render_masthead(frame, app, &shell);
    match app.screen {
        Screen::Chat => render_chat(frame, app, shell.body),
        Screen::Users => render_users(frame, app, shell.body),
        Screen::Server => render_server(frame, app, shell.body),
        Screen::Logs => render_logs(frame, app, shell.body),
        Screen::Lore => render_lore(frame, app, shell.body),
    }
    render_status(frame, app, shell.status);

    match app.mode {
        AppMode::ServerSetup => render_server_setup(frame, app),
        AppMode::Login | AppMode::LoginLoading => render_login(frame, app),
        AppMode::Command => render_palette(frame, app),
        AppMode::Prompt => render_prompt(frame, app),
        AppMode::Normal | AppMode::Input | AppMode::Help => {}
    }
    if app.show_help || app.mode == AppMode::Help {
        render_help(frame, app.help_scroll);
    }
    if let Some(error) = &app.error {
        render_notice(frame, error);
    }
}

fn render_masthead(frame: &mut Frame, app: &App, shell: &Shell) {
    let total = shell.mast.width;
    let tabs = tabs(shell.mast);
    let tabs_end = tabs
        .last()
        .map(|(_, x, label)| x + width(label) as u16)
        .unwrap_or(0);

    let mut brand = vec![span("wabi", bold(p().text))];
    if total >= NARROW {
        let room = side_width(total) as usize - 7;
        brand.push(span(
            format!("  {}", cut(host(&app.config.server_url), room)),
            fg(p().faint),
        ));
    }
    put(frame, inset(shell.mast, 1, 0), vec![Line::from(brand)]);

    rule(frame, shell.rule);
    for (screen, x, label) in &tabs {
        let current = *screen == app.screen;
        let cells = width(label) as u16;
        let at = Rect {
            x: *x,
            width: cells,
            ..shell.mast
        };
        put(
            frame,
            at,
            vec![Line::from(span(
                label.clone(),
                if current {
                    bold(p().text)
                } else {
                    fg(p().mute)
                },
            ))],
        );
        if current {
            let mark = Rect {
                x: *x,
                width: cells,
                ..shell.rule
            };
            put(
                frame,
                mark,
                vec![line("━".repeat(cells as usize), p().accent)],
            );
        }
    }

    let room = (shell.mast.x + total).saturating_sub(tabs_end + 4) as usize;
    let who = match &app.user {
        Some(user) => {
            let mut spans = vec![
                span("● ", fg(p().ok)),
                span(cut(&user.username, room.saturating_sub(2)), fg(p().text)),
            ];
            // Unknown until this session has signed in itself, so it is not guessed.
            if let Some(role) = user
                .highest_role
                .as_deref()
                .filter(|r| width(&user.username) + width(r) + 4 <= room)
            {
                spans.push(span(format!("  {role}"), fg(p().faint)));
            }
            spans
        }
        None => vec![span(cut("○ signed out", room), fg(p().mute))],
    };
    let cells = who.iter().map(|s| width(&s.content)).sum::<usize>() as u16;
    let at = Rect {
        x: (shell.mast.x + total).saturating_sub(cells + 1),
        width: cells,
        ..shell.mast
    };
    put(frame, at, vec![Line::from(who)]);
}

fn render_status(frame: &mut Frame, app: &App, area: Rect) {
    fill(frame, area, p().bg2);
    let area = inset(area, 1, 0);
    let cells = area.width as usize;

    let mut hints: Vec<(&str, &str)> = match app.mode {
        AppMode::Input => vec![("enter", "send"), ("esc", "stop writing")],
        AppMode::Normal => {
            let mut hints = Vec::new();
            if app.user.is_none() {
                hints.push(("l", "sign in"));
            }
            hints.extend(match app.screen {
                Screen::Chat => vec![
                    ("i", "write"),
                    ("j k", "channels"),
                    ("space", "next pane"),
                    ("/", "filter"),
                ],
                Screen::Users => vec![("j k", "people"), ("/", "filter"), ("r", "refresh")],
                Screen::Server => vec![("s", "switch server"), ("o", "sign out"), ("r", "refresh")],
                Screen::Logs => vec![("1-5", "screens")],
                Screen::Lore => vec![("j k", "move"), ("space", "next pane"), ("v", "read file")],
            });
            hints.extend([(":", "command"), ("q", "quit"), ("?", "help")]);
            hints
        }
        _ => vec![("esc", "close")],
    };
    let hint_cells = |hints: &[(&str, &str)]| {
        hints
            .iter()
            .map(|(k, w)| width(k) + width(w) + 4)
            .sum::<usize>()
            .saturating_sub(3)
    };
    // The least needed hint goes first; `? help`, which lists them all, stays.
    while hints.len() > 2 && hint_cells(&hints) + 24 > cells {
        hints.remove(hints.len() - 2);
    }

    let (dot, state, color) = if app.live.is_connected() {
        ("●", "live", p().ok)
    } else if app.config.token.is_some() {
        ("○", "checking for news", p().mute)
    } else {
        ("○", "signed out", p().mute)
    };
    let left = vec![
        span(format!("{dot} "), fg(color)),
        span(state, fg(p().mute)),
        span(format!("   {}", app.status), fg(p().faint)),
    ];
    let mut right = vec![Span::raw("  ")];
    for (i, (key, what)) in hints.iter().enumerate() {
        if i > 0 {
            right.push(Span::raw("   "));
        }
        right.push(span(*key, fg(p().text)));
        right.push(span(format!(" {what}"), fg(p().mute)));
    }
    put(frame, area, vec![ends(left, right, cells)]);
}

// ─── Chat ───────────────────────────────────────────────────────────────────

fn render_chat(frame: &mut Frame, app: &App, body: Rect) {
    let columns = chat_columns(app, body);
    if let Some(side) = columns.side {
        fill(frame, side, p().bg2);
        render_channels(frame, app, side);
        if side.width < body.width {
            divider(frame, side.x + side.width, body);
        }
    }
    if let Some(main) = columns.main {
        render_messages(frame, app, main);
    }
    if let Some(detail) = columns.detail {
        if columns.main.is_some() {
            divider(frame, detail.x - 1, body);
        }
        render_channel_facts(frame, app, detail);
    }
}

fn render_channels(frame: &mut Frame, app: &App, side: Rect) {
    let focused = app.focus == FocusPane::Left;
    if !app.channel_filter.is_empty() {
        let filter = ends(
            vec![
                span("/ ", fg(p().accent)),
                span(app.channel_filter.clone(), fg(p().text)),
            ],
            vec![span(" :filter", fg(p().faint))],
            side.width.saturating_sub(2) as usize,
        );
        put(frame, inset(side, 1, 0), vec![filter]);
    }
    let list = side_list(app, side);
    let cells = list.width as usize;
    let rows = side_rows(app, list.height as usize);
    if rows.is_empty() {
        let text = match (&app.user, app.channel_filter.is_empty()) {
            (_, false) => "Nothing matches the filter.",
            (None, _) => "Press l to sign in.",
            _ => "No channels yet.",
        };
        put(
            frame,
            inset(list, 1, 0),
            wrap(text, cells.saturating_sub(2))
                .into_iter()
                .map(|t| line(t, p().mute))
                .collect(),
        );
        return;
    }
    for (n, entry) in rows.into_iter().enumerate() {
        let at = row(list, n as u16);
        match entry {
            SideRow::Gap => {}
            SideRow::Header(label) => put(
                frame,
                inset(at, 1, 0),
                vec![kicker(label, cells.saturating_sub(2))],
            ),
            SideRow::Channel(channel) => {
                let active = Some(&channel.id) == app.active_channel.as_ref();
                let unread = app.unread.get(&channel.id).copied().unwrap_or(0);
                if active {
                    fill(frame, at, p().raise);
                }
                let name = if active || unread > 0 {
                    bold(p().text)
                } else {
                    fg(p().mute)
                };
                let glyph = if active && focused {
                    p().accent
                } else {
                    p().faint
                };
                let count = if unread > 0 {
                    vec![span(format!(" {unread}"), bold(p().accent))]
                } else {
                    Vec::new()
                };
                let left = vec![
                    span(format!("{} ", channel.kind.glyph()), fg(glyph)),
                    span(channel.name.clone(), name),
                ];
                put(
                    frame,
                    inset(at, 1, 0),
                    vec![ends(left, count, cells.saturating_sub(2))],
                );
            }
        }
    }
}

/// What a channel this app cannot draw is, and where it can be used.
fn elsewhere(kind: &ChannelKind) -> Option<(&'static str, &'static str)> {
    Some(match kind {
        ChannelKind::Voice => (
            "Voice channel",
            "Live audio runs in the web and desktop apps.",
        ),
        ChannelKind::Stage => ("Stage", "Live audio runs in the web and desktop apps."),
        ChannelKind::Planning => ("Planner", "The board opens in the web app's Planner."),
        ChannelKind::Lore => ("Repository", "Press 5 to browse its files here."),
        ChannelKind::Whiteboard => ("Whiteboard", "Drawing opens in the web and desktop apps."),
        ChannelKind::Wiki => ("Wiki", "Pages open in the web app."),
        ChannelKind::Forum => ("Forum", "Threads open in the web app."),
        ChannelKind::Gallery => ("Gallery", "Albums open in the web app."),
        ChannelKind::Incident => ("Incident", "Incident tracking opens in the web app."),
        ChannelKind::Reception => (
            "Reception desk",
            "The welcome and role board opens in the web app.",
        ),
        _ => return None,
    })
}

fn render_messages(frame: &mut Frame, app: &App, main: Rect) {
    let inner = inset(main, 2, 0);
    let cells = inner.width as usize;
    let channel = active_channel(app);

    let Some(channel) = channel else {
        let (title, text) = if app.user.is_some() {
            (
                "Pick a channel",
                "j and k move through the list on the left.",
            )
        } else {
            (
                "Welcome to Wabi",
                "Press l to sign in, or s on the Server screen to use another server.",
            )
        };
        let mut lines = vec![Line::from(span(title, bold(p().text)))];
        lines.extend(wrap(text, cells).into_iter().map(|t| line(t, p().mute)));
        put(frame, inset(inner, 0, 2), lines);
        return;
    };

    // Name, topic, and the one fact about who can read this.
    let mut left = vec![
        span(format!("{} ", channel.kind.glyph()), fg(p().accent)),
        span(channel.name.clone(), bold(p().text)),
    ];
    if let Some(topic) = channel.description.as_deref().filter(|d| !d.is_empty()) {
        left.push(span(
            format!("   {}", topic.replace('\n', " ")),
            fg(p().mute),
        ));
    }
    let right = match &app.channel_privacy {
        Some(privacy) => {
            let (words, color) = confidentiality(privacy);
            vec![span(format!("  {words}"), fg(color))]
        }
        None if channel.kind == ChannelKind::Dm => vec![span("  privacy unknown", fg(p().mute))],
        None => Vec::new(),
    };
    put(frame, row(inner, 0), vec![ends(left, right, cells)]);
    rule(frame, row(main, 1));

    if let Some((title, text)) = elsewhere(&channel.kind).filter(|_| !channel.kind.is_text_like()) {
        let mut lines = vec![Line::from(span(title, bold(p().text)))];
        lines.extend(wrap(text, cells).into_iter().map(|t| line(t, p().mute)));
        put(frame, inset(inner, 0, 3), lines);
        return;
    }

    let writing = app.mode == AppMode::Input;
    let typed = wrap(&app.input, cells.saturating_sub(3).max(1));
    let entry_rows = if writing {
        typed.len().min(5) as u16
    } else {
        1
    };
    let seam = main.height.saturating_sub(entry_rows + 1);
    let stream = Rect {
        height: seam.saturating_sub(2),
        ..inset(inner, 0, 2)
    };

    let messages = app
        .messages
        .get(&channel.id)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let me = app.user.as_ref().map(|u| u.username.as_str());
    let size = (cells.min(MEASURE), stream.height as usize);
    app.stream_size.set(size);
    let (lines, below) = stream_lines(messages, size, app.msg_scroll, me);
    if lines.is_empty() {
        let text = if app.messages.contains_key(&channel.id) {
            "Nothing here yet. Press i to write the first message."
        } else {
            "Loading…"
        };
        put(
            frame,
            inset(stream, 0, 1),
            wrap(text, cells)
                .into_iter()
                .map(|t| line(t, p().mute))
                .collect(),
        );
    } else {
        let top = stream.height.saturating_sub(lines.len() as u16);
        put(frame, inset(stream, 0, top), lines);
    }

    // The seam above the entry carries news: someone typing, or how far up you are.
    rule(frame, row(main, seam));
    let typing = app.typing_at_ms > 0
        && now_ms().saturating_sub(app.typing_at_ms) < 3_000
        && app.typing_channel.as_ref() == Some(&channel.id);
    let news = if below > 0 {
        Some((
            format!(" {} below · PgDn ", plural(below, "newer message")),
            p().accent,
        ))
    } else if typing {
        Some((
            format!(
                " {} is typing… ",
                app.typing_user.as_deref().unwrap_or("Someone")
            ),
            p().mute,
        ))
    } else {
        None
    };
    if let Some((text, color)) = news {
        put(
            frame,
            row(inset(main, 4, 0), seam),
            vec![line(cut(&text, cells.saturating_sub(4)), color)],
        );
    }

    let entry = inset(inner, 0, seam + 1);
    if writing {
        let first = typed.len() - entry_rows as usize;
        for (n, text) in typed[first..].iter().enumerate() {
            let mark = if first + n == 0 { "› " } else { "  " };
            put(
                frame,
                row(entry, n as u16),
                vec![Line::from(vec![
                    span(mark, bold(p().accent)),
                    span(text.clone(), fg(p().text)),
                ])],
            );
        }
        // Wrapping drops a space typed at the end; the cursor still has to move past it.
        let trailing = app.input.chars().rev().take_while(|c| *c == ' ').count();
        let x =
            (typed.last().map(|t| width(t)).unwrap_or(0) + trailing).min(cells.saturating_sub(3));
        frame.set_cursor_position(Position {
            x: entry.x + 2 + x as u16,
            y: entry.y + entry_rows - 1,
        });
    } else {
        let prompt = if app.config.token.is_some() {
            format!("Message {}", channel.name)
        } else {
            "Sign in to write".to_string()
        };
        put(
            frame,
            entry,
            vec![Line::from(vec![
                span("› ", fg(p().faint)),
                span(cut(&prompt, cells.saturating_sub(2)), fg(p().faint)),
            ])],
        );
    }
}

fn local(ms: i64) -> Option<DateTime<Local>> {
    DateTime::from_timestamp_millis(ms).map(|at| at.with_timezone(&Local))
}

fn day_label(day: NaiveDate) -> String {
    let today = Local::now().date_naive();
    if day == today {
        "Today".into()
    } else if Some(day) == today.pred_opt() {
        "Yesterday".into()
    } else {
        day.format("%A, %-d %B %Y").to_string()
    }
}

/// How far back the open conversation goes: with this many lines below, its first line is on top.
pub fn last_scroll(app: &App) -> usize {
    let Some(messages) = app.active_channel.as_ref().and_then(|id| app.messages.get(id)) else {
        return 0;
    };
    let (cells, height) = app.stream_size.get();
    let me = app.user.as_ref().map(|u| u.username.as_str());
    let (lines, _) = stream_lines(messages, (cells, usize::MAX), 0, me);
    lines.len().saturating_sub(height)
}

/// The last `height` lines of a conversation with `scroll` lines left below them, and how many
/// messages are not on screen to their end for it. Built from the newest message up, so a long
/// message can push older ones off the top but never the newest off the bottom.
fn stream_lines(
    messages: &[Message],
    (cells, height): (usize, usize),
    scroll: usize,
    me: Option<&str>,
) -> (Vec<Line<'static>>, usize) {
    let mut blocks: Vec<Vec<Line<'static>>> = Vec::new();
    let mut total = 0;
    for (i, message) in messages.iter().enumerate().rev() {
        if total >= height.saturating_add(scroll) {
            break;
        }
        let before = i.checked_sub(1).map(|j| &messages[j]);
        let at = local(message.timestamp);
        let day = at.map(|at| at.date_naive());
        let new_day = before.map_or(true, |b| {
            local(b.timestamp).map(|at| at.date_naive()) != day
        });
        let new_name = new_day
            || before.map_or(true, |b| {
                b.sender_id != message.sender_id
                    || b.sender_name != message.sender_name
                    || message.timestamp - b.timestamp > GROUP_MS
            });

        let mut block = Vec::new();
        if new_name && before.is_some() {
            block.push(Line::default());
        }
        if let (true, Some(day)) = (new_day, day) {
            let label = format!(" {} ", day_label(day));
            let dashes = cells.saturating_sub(width(&label));
            block.push(Line::from(vec![
                span("─".repeat(dashes / 2), fg(p().line)),
                span(label, fg(p().faint)),
                span("─".repeat(dashes - dashes / 2), fg(p().line)),
            ]));
            block.push(Line::default());
        }
        if new_name {
            let tint = p().names[message.sender_id.unsigned_abs() as usize % p().names.len()]
                .unwrap_or(p().text);
            let time = at
                .map(|at| at.format("%H:%M").to_string())
                .unwrap_or_default();
            block.push(Line::from(vec![
                span(
                    cut(&message.sender_name, cells.saturating_sub(7)),
                    bold(tint),
                ),
                span(format!("  {time}"), fg(p().faint)),
            ]));
        }
        let style = if message.failed {
            fg(p().err)
        } else if message.encrypted || crate::api::is_ciphertext(&message.text) {
            fg(p().faint).add_modifier(Modifier::ITALIC)
        } else {
            fg(p().text)
        };
        block.extend(body_lines(&message.display_text(), cells, style, me));
        total += block.len();
        blocks.push(block);
    }
    // A window that grew, or a list that got shorter: never past the first line.
    let scroll = scroll.min(total.saturating_sub(height));
    let mut under = 0;
    let below = blocks
        .iter()
        .take_while(|block| {
            under += block.len();
            under - block.len() < scroll
        })
        .count();
    let mut lines: Vec<Line<'static>> = blocks.into_iter().rev().flatten().collect();
    lines.truncate(total - scroll);
    lines.drain(..lines.len().saturating_sub(height));
    (lines, below)
}

/// A message's words as lines of at most `cells`. Bold and code look like it instead of showing
/// their marks, links and your own name stand out, quotes step back. A mark with no partner is text.
fn body_lines(text: &str, cells: usize, style: Style, me: Option<&str>) -> Vec<Line<'static>> {
    // Before counting: a control code between two stars would leave a pair nobody counted.
    let text = crate::text::plain(text);
    let mut lines = Vec::new();
    let (mut strong, mut code) = (false, false);
    let mut marks = (text.matches("**").count(), text.matches('`').count());
    for source in text.split('\n') {
        let quote = source.strip_prefix("> ");
        let bar = if quote.is_some() { "▏ " } else { "" };
        for part in wrap(
            quote.unwrap_or(source),
            cells.saturating_sub(width(bar)).max(1),
        ) {
            let mut spans = vec![span(bar, fg(p().faint))];
            let mut rest = part.as_str();
            while !rest.is_empty() {
                let bold_at = if code { None } else { rest.find("**") };
                let code_at = rest.find('`');
                let next = match (bold_at, code_at) {
                    (Some(b), Some(c)) => b.min(c),
                    (b, c) => b.or(c).unwrap_or(rest.len()),
                };
                let (before, after) = rest.split_at(next);
                let mut look = if quote.is_some() {
                    style.fg(p().mute)
                } else {
                    style
                };
                if strong {
                    look = look.add_modifier(Modifier::BOLD);
                }
                if code {
                    look = look.bg(p().raise);
                }
                spans.extend(word_spans(before, look, me));
                rest = if after.starts_with("**") {
                    marks.0 -= 1;
                    if strong || marks.0 > 0 {
                        strong = !strong
                    } else {
                        spans.push(span("**", look))
                    }
                    &after[2..]
                } else if after.starts_with('`') {
                    marks.1 -= 1;
                    if code || marks.1 > 0 {
                        code = !code
                    } else {
                        spans.push(span("`", look))
                    }
                    &after[1..]
                } else {
                    after
                };
            }
            lines.push(Line::from(spans));
        }
    }
    lines
}

fn word_spans(text: &str, style: Style, me: Option<&str>) -> Vec<Span<'static>> {
    text.split_inclusive(' ')
        .map(|word| {
            let bare = word.trim_end();
            let names_me = me.is_some_and(|me| {
                bare.strip_prefix('@').is_some_and(|name| {
                    name.trim_end_matches(|c: char| !c.is_alphanumeric())
                        .eq_ignore_ascii_case(me)
                })
            });
            if names_me {
                span(word, style.fg(p().accent).add_modifier(Modifier::BOLD))
            } else if bare.starts_with("https://") || bare.starts_with("http://") {
                span(word, style.fg(p().accent))
            } else {
                span(word, style)
            }
        })
        .collect()
}

/// Who can read a channel, from the server's policy for it. Its encryption is not independently
/// verified, so it is never called more than experimental.
fn confidentiality(privacy: &crate::api::ChannelPrivacy) -> (String, Color) {
    let words = match privacy.confidentiality.as_str() {
        "operator_blind_e2ee" => "experimental E2EE".to_string(),
        "server_readable" => "server-readable".to_string(),
        "" if privacy.e2ee => "experimental E2EE".to_string(),
        "" => "server-readable".to_string(),
        other => other.to_string(),
    };
    (words, if privacy.e2ee { p().seal } else { p().text })
}

fn render_channel_facts(frame: &mut Frame, app: &App, area: Rect) {
    let inner = inset(area, 2, 0);
    let cells = inner.width as usize;
    let title = if app.focus == FocusPane::Right {
        bold(p().accent)
    } else {
        fg(p().mute)
    };
    put(frame, row(inner, 0), vec![Line::from(span("About", title))]);
    rule(frame, row(area, 1));
    let Some(channel) = active_channel(app) else {
        put(
            frame,
            inset(inner, 0, 3),
            vec![line("No channel selected.", p().mute)],
        );
        return;
    };
    let mut lines = vec![Line::from(vec![
        span(format!("{} ", channel.kind.glyph()), fg(p().accent)),
        span(cut(&channel.name, cells.saturating_sub(2)), bold(p().text)),
    ])];
    if let Some(topic) = channel.description.as_deref().filter(|d| !d.is_empty()) {
        lines.extend(wrap(topic, cells).into_iter().map(|t| line(t, p().mute)));
    }
    lines.push(Line::default());
    lines.extend(fact("Kind", &channel.channel_type, p().text, cells));
    if let Some(privacy) = &app.channel_privacy {
        let retention = if privacy.retention.is_empty() {
            "unknown"
        } else {
            &privacy.retention
        };
        let (words, color) = confidentiality(privacy);
        lines.push(Line::default());
        lines.push(kicker("Privacy", cells));
        lines.extend(fact("Retention", retention, p().text, cells));
        lines.extend(fact("Content", &words, color, cells));
        if privacy.private_conversation {
            lines.extend(fact("Kept to", "a DM or group", p().text, cells));
        }
    }
    lines.push(Line::default());
    lines.push(line(cut(&channel.id, cells), p().faint));
    put(frame, inset(inner, 0, 3), lines);
}

// ─── Users ──────────────────────────────────────────────────────────────────

fn hex(color: &str) -> Option<Color> {
    let digits = color
        .strip_prefix('#')
        .filter(|d| d.len() == 6 && d.is_ascii())?;
    let part = |i: usize| u8::from_str_radix(&digits[i..i + 2], 16).ok();
    // An indexed theme means the terminal cannot show the exact colour.
    matches!(p().bg, Color::Rgb(..)).then_some(Color::Rgb(part(0)?, part(2)?, part(4)?))
}

fn list_title(frame: &mut Frame, area: Rect, title: &str, count: usize, filter: &str) {
    let mut left = vec![
        span(title, bold(p().text)),
        span(format!("  {count}"), fg(p().faint)),
    ];
    if !filter.is_empty() {
        left.push(span("   / ", fg(p().accent)));
        left.push(span(filter, fg(p().text)));
    }
    put(frame, row(inset(area, 2, 0), 0), vec![Line::from(left)]);
}

fn render_users(frame: &mut Frame, app: &App, body: Rect) {
    let (left, right) = split(frame, body, 40);
    let people = app.filtered_users();
    list_title(frame, left, "People", people.len(), &app.user_filter);

    let list = inset(left, 0, 2);
    let first = first_row(app.selected_user, people.len(), list.height as usize);
    for (n, person) in people
        .iter()
        .enumerate()
        .skip(first)
        .take(list.height as usize)
    {
        let at = row(list, (n - first) as u16);
        let selected = n == app.selected_user;
        if selected {
            fill(frame, at, p().raise);
        }
        let name = if selected {
            bold(p().text)
        } else {
            fg(p().mute)
        };
        let left = vec![
            span("■ ", fg(hex(&person.color).unwrap_or(p().faint))),
            span(person.username.clone(), name),
        ];
        let id = vec![span(format!(" {}", person.user_id), fg(p().faint))];
        put(
            frame,
            inset(at, 2, 0),
            vec![ends(left, id, at.width.saturating_sub(4) as usize)],
        );
    }

    let inner = inset(right, 2, if body.width < NARROW { 1 } else { 0 });
    let cells = inner.width as usize;
    let Some(person) = people.get(app.selected_user) else {
        let text = if app.users.is_empty() {
            "No people loaded yet. Press r to load them."
        } else {
            "Nobody matches the filter."
        };
        put(
            frame,
            inner,
            wrap(text, cells)
                .into_iter()
                .map(|t| line(t, p().mute))
                .collect(),
        );
        return;
    };
    let mut lines = vec![
        Line::from(span(cut(&person.username, cells), bold(p().text))),
        Line::default(),
    ];
    lines.extend(fact(
        "Account",
        &person.user_id.to_string(),
        p().text,
        cells,
    ));
    let mut color = fact("Colour", &person.color, p().text, cells);
    if let (Some(first), Some(swatch)) = (color.first_mut(), hex(&person.color)) {
        first.spans.push(span("  ■", fg(swatch)));
    }
    lines.extend(color);
    lines.push(Line::default());
    lines.push(kicker("Account help", cells));
    if app.is_adminish() {
        for (key, what) in [
            ("p", "Set a new password"),
            ("c", "Clear the sign-in lockout"),
        ] {
            lines.push(Line::from(vec![
                span(format!("{key}  "), bold(p().accent)),
                span(what, fg(p().text)),
            ]));
        }
    } else {
        // A remembered sign-in says who, not which role; only the owner can be looked up.
        let unknown = app
            .user
            .as_ref()
            .is_some_and(|user| user.highest_role.is_none());
        let text = if unknown {
            "For admins and the owner. If that is you, press l and sign in again: this app learns your role then."
        } else {
            "For admins and the owner."
        };
        lines.extend(wrap(text, cells).into_iter().map(|t| line(t, p().mute)));
    }
    put(frame, inner, lines);
}

// ─── Server ─────────────────────────────────────────────────────────────────

fn words(raw: &str) -> String {
    if raw.is_empty() {
        "unknown".into()
    } else {
        raw.replace('_', " ")
    }
}

fn render_server(frame: &mut Frame, app: &App, body: Rect) {
    let (left, right) = split(frame, body, 50);
    let inner = inset(left, 2, 0);
    let cells = inner.width as usize;
    let yes_no = |b: bool| if b { "yes" } else { "no" };

    let mut lines = vec![Line::from(span("Server", bold(p().text))), Line::default()];
    lines.extend(fact("Address", &app.config.server_url, p().text, cells));
    let role = app.user.as_ref().and_then(|u| u.highest_role.as_deref());
    let sign_in = match (&app.user, app.config.token.is_some()) {
        (Some(user), true) => format!(
            "{}{}",
            user.username,
            role.map(|r| format!(", {r}")).unwrap_or_default()
        ),
        _ => "signed out".into(),
    };
    lines.extend(fact("Signed in as", &sign_in, p().text, cells));
    match serde_json::from_str::<serde_json::Value>(&app.health_blob) {
        Ok(serde_json::Value::Object(health)) => {
            let get = |key: &str| health.get(key).and_then(|v| v.as_str()).map(str::to_string);
            let status = get("status").unwrap_or_else(|| "unknown".into());
            let color = if status == "ok" { p().ok } else { p().warn };
            lines.extend(fact("Health", &status, color, cells));
            if let Some(version) = get("version") {
                lines.extend(fact("Version", &version, p().text, cells));
            }
        }
        _ if app.health_blob.is_empty() => {
            lines.extend(fact("Health", "not checked yet", p().mute, cells))
        }
        _ => lines.extend(fact("Health", &app.health_blob, p().text, cells)),
    }

    lines.push(Line::default());
    lines.push(kicker("Privacy contract", cells));
    match &app.privacy_summary {
        Some(privacy) => {
            for (label, value) in [
                ("Content", words(&privacy.confidentiality)),
                ("E2EE rooms", yes_no(privacy.e2ee_available).to_string()),
                (
                    "Automation",
                    format!(
                        "{} in private places",
                        yes_no(privacy.private_content_automation)
                    ),
                ),
                (
                    "Report evidence",
                    if privacy.reports_preserve_evidence {
                        "kept".into()
                    } else {
                        "not kept".to_string()
                    },
                ),
                ("Analytics", words(&privacy.analytics_scope)),
                ("Outside services", words(&privacy.external_processing)),
            ] {
                lines.extend(fact(label, &value, p().text, cells));
            }
        }
        None if app.privacy_summary_unavailable => {
            lines.extend(
                wrap(
                    "This server does not publish one. Older servers do not; r asks again.",
                    cells,
                )
                .into_iter()
                .map(|t| line(t, p().mute)),
            );
        }
        None => lines.push(line("Loading…", p().mute)),
    }
    put(frame, inner, lines);

    let inner = inset(right, 2, if body.width < NARROW { 1 } else { 0 });
    let cells = inner.width as usize;
    let mut lines = vec![
        Line::from(span("In numbers", bold(p().text))),
        Line::default(),
    ];
    if let Some(stats) = &app.stats {
        let mut tiles: Vec<(&str, u64, Color)> = vec![
            ("people", stats.total_users, p().text),
            ("online", stats.online_users, p().text),
            ("channels", stats.total_channels, p().text),
            ("roles", stats.total_roles, p().text),
        ];
        let extra = [
            ("seen today", stats.users_seen_24h),
            ("bots", stats.bot_users),
        ];
        tiles.extend(
            extra
                .into_iter()
                .filter_map(|(label, n)| n.map(|n| (label, n, p().text))),
        );
        if stats.total_messages > 0 {
            tiles.push(("messages", stats.total_messages, p().text));
        }
        if stats.total_emojis > 0 {
            tiles.push(("emoji", stats.total_emojis, p().text));
        }
        // What needs someone's attention is always there, and lights up when it is not zero.
        for (label, n) in [
            ("muted", stats.muted_users),
            ("banned", stats.banned_users),
            ("open reports", stats.open_reports),
        ] {
            tiles.push((label, n, if n > 0 { p().warn } else { p().faint }));
        }
        let per_row = (cells / 13).max(1);
        for chunk in tiles.chunks(per_row) {
            lines.push(Line::from(
                chunk
                    .iter()
                    .map(|(_, n, color)| span(fit(&n.to_string(), 13), bold(*color)))
                    .collect::<Vec<_>>(),
            ));
            lines.push(Line::from(
                chunk
                    .iter()
                    .map(|(label, _, _)| span(fit(label, 13), fg(p().mute)))
                    .collect::<Vec<_>>(),
            ));
            lines.push(Line::default());
        }
        if !stats.channels_by_kind.is_empty() {
            lines.push(kicker("Channels by kind", cells));
            let most = stats
                .channels_by_kind
                .iter()
                .map(|(_, n)| *n)
                .max()
                .unwrap_or(1)
                .max(1);
            let room = cells.saturating_sub(20).max(1) as u64;
            for (kind, n) in &stats.channels_by_kind {
                let bar = (n * room).div_ceil(most) as usize;
                lines.push(Line::from(vec![
                    span(fit(kind, 14), fg(p().mute)),
                    span("▬".repeat(bar), fg(p().line_strong)),
                    span(format!(" {n}"), fg(p().text)),
                ]));
            }
        }
    } else {
        lines.extend(
            wrap(
                "Admins and the owner see the server's numbers here. Press r after signing in.",
                cells,
            )
            .into_iter()
            .map(|t| line(t, p().mute)),
        );
    }
    put(frame, inner, lines);
}

// ─── Logs ───────────────────────────────────────────────────────────────────

fn render_logs(frame: &mut Frame, app: &App, body: Rect) {
    list_title(frame, body, "This session", app.logs.len(), "");
    let inner = inset(body, 2, 2);
    let cells = inner.width as usize;
    if app.logs.is_empty() {
        put(
            frame,
            inner,
            vec![line("Nothing has happened yet.", p().mute)],
        );
        return;
    }
    let mut lines = Vec::new();
    for entry in &app.logs {
        let (time, text) = entry
            .strip_prefix('[')
            .and_then(|e| e.split_once("] "))
            .unwrap_or(("", entry));
        for (i, part) in wrap(text, cells.saturating_sub(10).max(1))
            .into_iter()
            .enumerate()
        {
            let time = if i == 0 { time } else { "" };
            lines.push(Line::from(vec![
                span(fit(time, 10), fg(p().faint)),
                span(part, fg(p().text)),
            ]));
        }
    }
    lines.drain(..lines.len().saturating_sub(inner.height as usize));
    put(frame, inner, lines);
}

// ─── Lore ───────────────────────────────────────────────────────────────────

fn render_lore(frame: &mut Frame, app: &App, body: Rect) {
    let (left, right) = split(frame, body, 32);
    let repos = app.lore_channels();
    let in_list = app.focus == FocusPane::Left;
    list_title(frame, left, "Repositories", repos.len(), "");

    let list = inset(left, 0, 2);
    if repos.is_empty() {
        let cells = list.width.saturating_sub(4) as usize;
        put(
            frame,
            inset(list, 2, 0),
            wrap(
                "None yet. :lore new <name> makes one with its channel.",
                cells,
            )
            .into_iter()
            .map(|t| line(t, p().mute))
            .collect(),
        );
    }
    let shown = list.height as usize / 2;
    let first = first_row(app.lore_selected, repos.len(), shown);
    for (n, channel) in repos.iter().enumerate().skip(first).take(shown) {
        let at = Rect {
            height: 2,
            ..row(list, (n - first) as u16 * 2)
        };
        let selected = n == app.lore_selected;
        if selected {
            fill(frame, at, p().raise);
        }
        let id = crate::api::ApiClient::parse_channel_id(&channel.id);
        let files = id
            .as_ref()
            .and_then(|id| app.lore_files.get(id))
            .map(Vec::len);
        let (state, color) = match id.as_ref().and_then(|id| app.lore_repos.get(id)) {
            Some(Some(repo)) => {
                let read_only = if repo.class == "mirror" {
                    ", read-only"
                } else {
                    ""
                };
                (
                    format!("{}{read_only}", plural(files.unwrap_or(0), "file")),
                    p().faint,
                )
            }
            Some(None) => ("no repository yet".into(), p().warn),
            None => ("…".into(), p().faint),
        };
        let glyph = if selected && in_list {
            p().accent
        } else {
            p().faint
        };
        let cells = at.width.saturating_sub(4) as usize;
        let name = if selected {
            bold(p().text)
        } else {
            fg(p().mute)
        };
        put(
            frame,
            inset(at, 2, 0),
            vec![
                Line::from(vec![
                    span("◇ ", fg(glyph)),
                    span(cut(&channel.name, cells.saturating_sub(2)), name),
                ]),
                line(format!("  {}", cut(&state, cells.saturating_sub(2))), color),
            ],
        );
    }

    let inner = inset(right, 2, if body.width < NARROW { 1 } else { 0 });
    let cells = inner.width as usize;
    let selected = app.selected_lore_channel_id();
    let name = repos
        .get(app.lore_selected)
        .map(|c| c.name.as_str())
        .unwrap_or("");
    let mut lines = vec![Line::from(span(cut(name, cells), bold(p().text)))];
    match selected.as_ref().and_then(|id| app.lore_repos.get(id)) {
        Some(Some(repo)) => {
            lines.push(line(
                cut(
                    &format!("{}/{}", repo.lore_server_url, repo.repo_name),
                    cells,
                ),
                p().mute,
            ));
            if let Some(source) = &repo.imported_from {
                lines.push(line(
                    cut(&format!("imported from {source}"), cells),
                    p().mute,
                ));
            }
        }
        Some(None) => lines.extend(
            wrap(
                "No repository yet. :lore push <folder> makes one and fills it.",
                cells,
            )
            .into_iter()
            .map(|t| line(t, p().warn)),
        ),
        None if selected.is_some() => lines.push(line("Loading…", p().mute)),
        None => {}
    }
    lines.push(Line::default());

    let room = |lines: &[Line]| (inner.height as usize).saturating_sub(lines.len() + 1);
    if let (Some(preview), false) = (&app.lore_preview, in_list) {
        lines.push(ends(
            vec![span(preview.path.clone(), bold(p().accent))],
            vec![span("  esc closes", fg(p().faint))],
            cells,
        ));
        let gutter = preview.lines.len().to_string().len() + 2;
        let room = room(&lines) + 1;
        for (n, text) in preview
            .lines
            .iter()
            .enumerate()
            .skip(preview.scroll)
            .take(room)
        {
            lines.push(Line::from(vec![
                span(format!("{:>1$}  ", n + 1, gutter - 2), fg(p().faint)),
                span(cut(text, cells.saturating_sub(gutter)), fg(p().text)),
            ]));
        }
    } else if let Some(files) = selected.as_ref().and_then(|id| app.lore_files.get(id)) {
        lines.push(kicker(&plural(files.len(), "file"), cells));
        if files.is_empty() {
            lines.push(line("Nothing in it yet.", p().mute));
        }
        let room = room(&lines) + 1;
        let first = first_row(app.lore_file_cursor, files.len(), room);
        for (n, file) in files.iter().enumerate().skip(first).take(room) {
            let at_cursor = n == app.lore_file_cursor && !in_list;
            let (folder, base) = file
                .path
                .rsplit_once('/')
                .map(|(f, b)| (format!("{f}/"), b))
                .unwrap_or((String::new(), &file.path));
            let style = if at_cursor {
                bold(p().accent)
            } else {
                fg(p().text)
            };
            lines.push(ends(
                vec![
                    span(if at_cursor { "› " } else { "  " }, style),
                    span(folder, fg(p().faint)),
                    span(base, style),
                ],
                vec![span(format!("  {}", human_size(file.size)), fg(p().faint))],
                cells,
            ));
        }
    }
    put(frame, inner, lines);
}

// ─── Dialogs ────────────────────────────────────────────────────────────────

/// Quiets everything behind, then opens a framed page of `cells` × `rows` content. `top` pins it
/// near the top (the palette); otherwise it is centred.
fn dialog(frame: &mut Frame, title: &str, cells: u16, rows: u16, top: Option<u16>) -> Rect {
    let screen = frame.area();
    for cell in &mut frame.buffer_mut().content {
        cell.set_fg(p().line_strong).set_bg(p().bg);
        cell.modifier = Modifier::empty();
    }
    let (w, h) = ((cells + 6).min(screen.width), (rows + 4).min(screen.height));
    let area = Rect {
        x: screen.x + (screen.width - w) / 2,
        y: screen.y
            + top
                .unwrap_or((screen.height - h) / 2)
                .min(screen.height - h),
        width: w,
        height: h,
    };
    frame.render_widget(Clear, area);
    frame.render_widget(
        Block::bordered()
            .border_type(BorderType::Rounded)
            .border_style(fg(p().line_strong))
            .title(Line::from(span(format!(" {title} "), bold(p().text))))
            .style(Style::default().bg(p().bg).fg(p().text)),
        area,
    );
    Rect {
        x: area.x + 3,
        y: area.y + 2,
        width: w.saturating_sub(6),
        height: h.saturating_sub(4),
    }
}

/// Label above, value on a field below; the focused one holds the cursor.
fn field(
    frame: &mut Frame,
    area: Rect,
    label: &str,
    value: &str,
    placeholder: &str,
    focused: bool,
) {
    put(
        frame,
        row(area, 0),
        vec![line(label, if focused { p().accent } else { p().mute })],
    );
    let box_ = row(area, 1);
    fill(frame, box_, p().sink);
    let cells = box_.width.saturating_sub(3) as usize;
    // Longer than the field: the end is what is being typed.
    let mut shown = value.to_string();
    while width(&shown) > cells {
        shown.remove(0);
    }
    let text = if value.is_empty() {
        line(cut(placeholder, cells), p().faint)
    } else {
        line(shown.clone(), p().text)
    };
    put(frame, inset(box_, 1, 0), vec![text]);
    if focused {
        frame.set_cursor_position(Position {
            x: box_.x + 1 + width(&shown) as u16,
            y: box_.y,
        });
    }
}

fn keys(pairs: &[(&str, &str)]) -> Line<'static> {
    let mut spans = Vec::new();
    for (i, (key, what)) in pairs.iter().enumerate() {
        if i > 0 {
            spans.push(Span::raw("   "));
        }
        spans.push(span(*key, fg(p().text)));
        spans.push(span(format!(" {what}"), fg(p().mute)));
    }
    Line::from(spans)
}

fn bullets(secret: &str) -> String {
    "•".repeat(secret.chars().count())
}

fn render_server_setup(frame: &mut Frame, app: &App) {
    let area = dialog(frame, "Connect to a server", 52, 5, None);
    field(
        frame,
        area,
        "Server address",
        &app.server_input,
        "wabi.example.org or localhost:3000",
        app.error.is_none(),
    );
    put(
        frame,
        row(area, 4),
        vec![keys(&[("enter", "connect"), ("esc", "cancel")])],
    );
}

fn render_login(frame: &mut Frame, app: &App) {
    let area = dialog(frame, "Sign in", 44, 9, None);
    let loading = app.mode == AppMode::LoginLoading;
    let ready = !loading && app.error.is_none();
    put(
        frame,
        row(area, 0),
        vec![line(
            cut(host(&app.config.server_url), area.width as usize),
            p().faint,
        )],
    );
    field(
        frame,
        inset(area, 0, 2),
        "Username",
        &app.login_username,
        "",
        ready && app.login_field == 0,
    );
    field(
        frame,
        inset(area, 0, 5),
        "Password",
        &bullets(&app.login_password),
        "",
        ready && app.login_field == 1,
    );
    let foot = if loading {
        line("Signing in…", p().accent)
    } else {
        keys(&[
            ("enter", "sign in"),
            ("tab", "next field"),
            ("esc", "cancel"),
        ])
    };
    put(frame, row(area, 8), vec![foot]);
}

/// Every reset by staff is recorded (server: `staff_resets.rs`).
const STAFF_RESET_NOTE: &str = "They will be told at sign-in; the owner can see it.";

fn render_prompt(frame: &mut Frame, app: &App) {
    let secret = matches!(
        app.prompt_kind,
        Some(PromptKind::ResetPassword | PromptKind::ResetPasswordOwn)
    );
    let area = dialog(
        frame,
        "Set a new password",
        if secret { 54 } else { 48 },
        if secret { 7 } else { 5 },
        None,
    );
    let value = if secret {
        bullets(&app.prompt)
    } else {
        app.prompt.clone()
    };
    field(
        frame,
        area,
        &cut(&app.prompt_title, area.width as usize),
        &value,
        "",
        app.error.is_none(),
    );
    if secret {
        put(
            frame,
            row(area, 4),
            vec![Line::from(span(STAFF_RESET_NOTE, fg(p().mute)))],
        );
    }
    put(
        frame,
        row(area, if secret { 6 } else { 4 }),
        vec![keys(&[("enter", "confirm"), ("esc", "cancel")])],
    );
}

fn render_palette(frame: &mut Frame, app: &App) {
    let found = suggestions(app);
    let shown = found.len().clamp(1, 9);
    let area = dialog(frame, "Command", 62, shown as u16 + 4, Some(2));
    let cells = area.width as usize;
    put(
        frame,
        area,
        vec![Line::from(vec![
            span(": ", bold(p().accent)),
            span(cut(&app.command, cells.saturating_sub(3)), fg(p().text)),
        ])],
    );
    let x = (2 + width(&app.command)).min(cells.saturating_sub(1)) as u16;
    frame.set_cursor_position(Position {
        x: area.x + x,
        y: area.y,
    });
    rule(frame, row(area, 1));
    let mut lines: Vec<Line> = found
        .iter()
        .take(shown)
        .enumerate()
        .map(|(i, s)| {
            let label = 26.min(cells / 2);
            let style = if i == 0 { bold(p().text) } else { fg(p().text) };
            Line::from(vec![
                span(fit(&s.label, label), style),
                span(
                    cut(&s.what.replace('\n', " "), cells.saturating_sub(label)),
                    fg(p().mute),
                ),
            ])
        })
        .collect();
    if lines.is_empty() {
        lines.push(line(
            "Nothing fits. ? on any screen lists every command.",
            p().mute,
        ));
    }
    lines.push(Line::default());
    lines.push(keys(&[
        ("tab", "complete"),
        ("enter", "run"),
        ("esc", "close"),
    ]));
    put(frame, inset(area, 0, 2), lines);
}

type Section = (&'static str, &'static [(&'static str, &'static str)]);

const HELP_LEFT: &[Section] = &[
    (
        "Everywhere",
        &[
            ("1-5  tab", "switch screens"),
            (":", "run a command"),
            ("r", "load again"),
            ("l", "sign in"),
            ("q", "quit"),
        ],
    ),
    (
        "Chat",
        &[
            ("j k", "previous, next channel"),
            ("i", "write"),
            ("pgup pgdn", "older, newer messages"),
            ("space", "next pane"),
            ("/", "filter channels"),
        ],
    ),
    ("Server", &[("s", "switch server"), ("o", "sign out")]),
];

const HELP_RIGHT: &[Section] = &[
    (
        "Users",
        &[
            ("j k  /", "move, filter"),
            ("p", "set a new password"),
            ("c", "clear sign-in lockout"),
        ],
    ),
    (
        "Lore",
        &[
            ("j k", "repositories, or files"),
            ("space h l", "change pane"),
            ("v", "read the file"),
            (":lore new", "repository and channel"),
            (":lore push", "commit a folder"),
            (":lore import", "bring in a git repo"),
        ],
    ),
    (
        "Screen",
        &[
            (":theme", "change the colours"),
            (":fps 20", "refresh rate"),
            (":poll 3", "seconds between checks"),
            (":eink", "slow and calm"),
        ],
    ),
];

fn help_lines(sections: &[Section], cells: usize) -> Vec<Line<'static>> {
    let mut lines = Vec::new();
    for (title, entries) in sections {
        if !lines.is_empty() {
            lines.push(Line::default());
        }
        lines.push(kicker(title, cells));
        for (key, what) in *entries {
            let key_cells = 13.min(cells / 2);
            lines.push(Line::from(vec![
                span(fit(key, key_cells), fg(p().text)),
                span(cut(what, cells.saturating_sub(key_cells)), fg(p().mute)),
            ]));
        }
    }
    lines
}

const HELP_NOTE: &str = "Encrypted rooms show placeholders: this app holds no room keys.";

fn render_help(frame: &mut Frame, scroll: usize) {
    let screen = frame.area();
    let room = screen.width.saturating_sub(6);
    if room >= 66 {
        let column = (room.min(74) - 4) / 2;
        let left = help_lines(HELP_LEFT, column as usize);
        let right = help_lines(HELP_RIGHT, column as usize);
        let rows = left.len().max(right.len()) as u16 + 2;
        if rows + 4 <= screen.height {
            let area = dialog(frame, "Help", column * 2 + 4, rows, None);
            put(
                frame,
                Rect {
                    width: column,
                    ..area
                },
                left,
            );
            put(
                frame,
                Rect {
                    x: area.x + column + 4,
                    width: column,
                    ..area
                },
                right,
            );
            put(
                frame,
                row(area, rows - 1),
                vec![line(cut(HELP_NOTE, area.width as usize), p().faint)],
            );
            return;
        }
    }
    let cells = room.min(44);
    let lines = help_column(cells as usize);
    let shown = (lines.len() as u16)
        .min(screen.height.saturating_sub(6))
        .max(1);
    let last = lines.len() - shown as usize;
    let area = dialog(frame, "Help", cells, shown + 2, None);
    let first = scroll.min(last);
    put(
        frame,
        Rect {
            height: shown,
            ..area
        },
        lines.into_iter().skip(first).collect(),
    );
    let more = if last > 0 {
        vec![("j k", "scroll"), ("esc", "close")]
    } else {
        vec![("esc", "close")]
    };
    put(frame, row(area, shown + 1), vec![keys(&more)]);
}

fn help_column(cells: usize) -> Vec<Line<'static>> {
    let mut lines = help_lines(HELP_LEFT, cells);
    lines.push(Line::default());
    lines.extend(help_lines(HELP_RIGHT, cells));
    lines.push(Line::default());
    lines.extend(
        wrap(HELP_NOTE, cells)
            .into_iter()
            .map(|t| line(t, p().faint)),
    );
    lines
}

/// The furthest the help page can scroll in a terminal of `height` rows.
pub fn help_end(width: u16, height: u16) -> usize {
    help_column(width.saturating_sub(6).min(44) as usize)
        .len()
        .saturating_sub(height.saturating_sub(6).max(1) as usize)
}

fn render_notice(frame: &mut Frame, error: &str) {
    let cells = 52.min(frame.area().width.saturating_sub(6)) as usize;
    let room = frame.area().height.saturating_sub(8) as usize;
    let mut lines: Vec<Line> = wrap(error, cells)
        .into_iter()
        .take(room.max(1))
        .map(|t| line(t, p().text))
        .collect();
    lines.push(Line::default());
    lines.push(keys(&[("esc", "close")]));
    let area = dialog(
        frame,
        "That did not work",
        cells as u16,
        lines.len() as u16,
        None,
    );
    // The one dialog whose name is a colour: red only ever means this.
    let title = Rect {
        x: area.x - 1,
        y: area.y - 2,
        width: 17.min(area.width),
        height: 1,
    }
    .intersection(frame.area());
    frame.buffer_mut().set_style(title, bold(p().err));
    put(frame, area, lines);
}

#[cfg(test)]
#[path = "ui_tests.rs"]
mod tests;
