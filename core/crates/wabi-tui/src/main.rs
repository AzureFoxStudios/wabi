//! Wabi TUI — terminal admin / power-user client

mod api;
mod app;
mod commands;
mod config;
mod live;
mod room;
mod text;
mod theme;
mod ui;

use anyhow::Result;
use app::App;
use std::time::{Duration, Instant};

/// Restores terminal to a usable state on drop, including during panics.
struct TerminalGuard;

impl Drop for TerminalGuard {
    fn drop(&mut self) {
        let _ = crossterm::terminal::disable_raw_mode();
        let _ = crossterm::execute!(
            std::io::stdout(),
            crossterm::terminal::LeaveAlternateScreen,
            crossterm::event::DisableMouseCapture,
            crossterm::event::DisableBracketedPaste,
            crossterm::cursor::Show,
        );
    }
}

#[tokio::main]
async fn main() -> Result<()> {
    // Log to file so stderr doesn't trash the TUI.
    let log_path = std::env::temp_dir().join("wabi-tui.log");
    let log_file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&log_path)
        .ok();

    let subscriber = tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::from_default_env()
                .add_directive("wabi_tui=info".parse().unwrap()),
        )
        .with_target(false)
        .with_ansi(false);

    if let Some(f) = log_file {
        subscriber.with_writer(std::sync::Mutex::new(f)).init();
    } else {
        subscriber.with_writer(std::io::sink).init();
    }

    crossterm::terminal::enable_raw_mode()?;
    crossterm::execute!(
        std::io::stdout(),
        crossterm::terminal::EnterAlternateScreen,
        crossterm::event::EnableMouseCapture,
        crossterm::event::EnableBracketedPaste,
    )?;

    let _guard = TerminalGuard;

    let backend = ratatui::backend::CrosstermBackend::new(std::io::stdout());
    let mut terminal = ratatui::Terminal::new(backend)?;
    let mut app = App::new().await?;

    let res = run_app(&mut terminal, &mut app).await;

    drop(_guard);

    if let Err(err) = res {
        eprintln!("Error: {err:?}");
        eprintln!("Log: {}", log_path.display());
        std::process::exit(1);
    }

    Ok(())
}

/// How often an idle screen is drawn anyway, for what changes with the clock alone: "is typing…"
/// going away, and the day dividers at midnight.
const IDLE_REDRAW: Duration = Duration::from_secs(1);

async fn run_app(
    terminal: &mut ratatui::Terminal<ratatui::backend::CrosstermBackend<std::io::Stdout>>,
    app: &mut App,
) -> Result<()> {
    use crossterm::event::{Event, KeyCode, KeyEventKind, KeyModifiers};
    let mut last_draw: Option<Instant> = None;

    loop {
        // Drain network/bg results first so dirty is accurate.
        app.poll_bg();

        // Drawing costs, even when nothing differs: only on a change, or at the slow idle beat.
        // E-ink: a low fps also stretches that beat (less ghosting, less power).
        let frame_budget = Duration::from_millis(app.config.frame_ms());
        let idle_beat = IDLE_REDRAW.max(frame_budget);
        if app.dirty || last_draw.map_or(true, |at| at.elapsed() >= idle_beat) {
            terminal.draw(|frame| ui::render(frame, app))?;
            app.dirty = false;
            last_draw = Some(Instant::now());
        }

        // Wakes at the frame rate to pick up network results, never busier than that.
        if crossterm::event::poll(frame_budget)? {
            match crossterm::event::read()? {
                Event::Key(key) if key.kind == KeyEventKind::Press => {
                    // AltGr arrives as Ctrl+Alt on some terminals and types real letters.
                    let chord = key.modifiers.contains(KeyModifiers::CONTROL)
                        && !key.modifiers.contains(KeyModifiers::ALT);
                    match key.code {
                        KeyCode::Char('c') if chord => break,
                        KeyCode::Char(_) if chord => {}
                        code => match app.handle_key(code) {
                            Ok(false) => break,
                            Ok(true) => {}
                            Err(e) => app.set_error(e.to_string()),
                        },
                    }
                    if app.should_quit {
                        break;
                    }
                }
                Event::Key(_) => {}
                Event::Mouse(mouse) => {
                    let size = terminal.size()?;
                    app.handle_mouse(mouse, ratatui::layout::Rect::new(0, 0, size.width, size.height));
                }
                Event::Paste(text) => app.handle_paste(&text),
                // Resize, focus: force paint
                _ => app.mark_dirty(),
            }
        }

        // End the sign-in on the server before the next key is read, so a
        // quit pressed right after logout cannot cut the request off.
        // logout() gives up after 5 seconds; local logout already happened.
        app.finish_pending_server_logout().await;

        if app.pending_connect {
            if let Err(e) = app.do_connect().await {
                app.set_error(e.to_string());
            }
            app.mark_dirty();
        }
    }

    Ok(())
}
