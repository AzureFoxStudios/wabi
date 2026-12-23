//! What can be typed after `:`. One list feeds the palette, Tab completion and nothing else has to
//! repeat it.

use crate::app::App;

pub struct Command {
    pub name: &'static str,
    pub args: &'static str,
    pub what: &'static str,
}

const fn c(name: &'static str, args: &'static str, what: &'static str) -> Command {
    Command { name, args, what }
}

pub const COMMANDS: &[Command] = &[
    c("goto", "<channel>", "Jump to a channel"),
    c("filter", "<text>", "Show only matching channels"),
    c("ufilter", "<text>", "Show only matching people"),
    c("chat", "", "Channels and messages"),
    c("users", "", "People and account help"),
    c("server", "", "Connection, health and numbers"),
    c("logs", "", "What this app has been doing"),
    c("lore", "", "Repositories"),
    c("lore new", "<name>", "New repository with its channel"),
    c(
        "lore push",
        "<folder>",
        "Commit a local folder to the repository",
    ),
    c("lore import", "<git url>", "Import a git repository"),
    c("lore health", "", "Is the repository service up?"),
    c("refresh", "", "Load this screen again"),
    c("login", "", "Sign in"),
    c("logout", "", "Sign out of this server"),
    c("theme", "<name>", "Change the colours"),
    c("fps", "<n>", "Screen refresh rate, 0.2 to 60"),
    c("poll", "<seconds>", "How often to check when live is down"),
    c("eink", "", "Slow refresh for e-ink panels"),
    c("help", "", "Every key and command"),
    c("quit", "", "Leave Wabi"),
];

pub struct Suggestion {
    /// The command line after Tab.
    pub insert: String,
    pub label: String,
    pub what: String,
    needs_args: bool,
}

/// Commands that fit what has been typed; after `goto `, the channels that do.
pub fn suggestions(app: &App) -> Vec<Suggestion> {
    let typed = app.command.trim_start().to_lowercase();
    if let Some(name) = typed.strip_prefix("goto ") {
        let name = name.trim();
        return app
            .channels
            .iter()
            .filter(|ch| !matches!(ch.kind, crate::api::ChannelKind::Category))
            .filter(|ch| ch.name.to_lowercase().contains(name))
            .map(|ch| Suggestion {
                insert: format!("goto {}", ch.name),
                label: format!("{} {}", ch.kind.glyph(), ch.name),
                what: ch.description.clone().unwrap_or_default(),
                needs_args: false,
            })
            .collect();
    }
    if let Some(name) = typed.strip_prefix("theme ") {
        return crate::theme::THEMES
            .iter()
            .filter(|theme| theme.starts_with(name.trim()))
            .map(|theme| Suggestion {
                insert: format!("theme {theme}"),
                label: theme.to_string(),
                what: String::new(),
                needs_args: false,
            })
            .collect();
    }
    let to_suggestion = |cmd: &Command, insert: String| Suggestion {
        insert,
        label: format!("{} {}", cmd.name, cmd.args).trim_end().to_string(),
        what: cmd.what.into(),
        needs_args: !cmd.args.is_empty(),
    };
    let found: Vec<Suggestion> = COMMANDS
        .iter()
        .filter(|cmd| cmd.name.starts_with(typed.as_str()))
        .map(|cmd| {
            to_suggestion(
                cmd,
                format!("{}{}", cmd.name, if cmd.args.is_empty() { "" } else { " " }),
            )
        })
        .collect();
    if !found.is_empty() {
        return found;
    }
    // Past the name and into its arguments: keep saying what the command does.
    COMMANDS
        .iter()
        .filter(|cmd| typed.starts_with(&format!("{} ", cmd.name)))
        .max_by_key(|cmd| cmd.name.len())
        .map(|cmd| to_suggestion(cmd, app.command.clone()))
        .into_iter()
        .collect()
}

/// What Enter runs: the line as typed, or the one command its letters can only mean.
pub fn resolve(app: &App) -> String {
    let typed = app.command.trim();
    if !typed.is_empty() && !COMMANDS.iter().any(|cmd| cmd.name == typed) {
        if let [only] = suggestions(app).as_slice() {
            if !only.needs_args {
                return only.insert.clone();
            }
        }
    }
    typed.to_string()
}
