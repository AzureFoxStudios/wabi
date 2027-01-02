#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[allow(unused_mut)]
    let mut context = tauri::generate_context!();
    // Before GTK or any thread exists: these may set an environment variable.
    // The second one asks what the first one chose.
    #[cfg(target_os = "linux")]
    linux_window::choose_backend(&context.config().identifier);
    #[cfg(target_os = "linux")]
    linux_media::apply_rendering_workarounds();
    #[cfg(target_os = "linux")]
    native_language::apply_saved_language();
    let builder = tauri::Builder::default();
    // Register before other plugins so secondary launches never initialize resources.
    #[cfg(not(mobile))]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _, _| {
        desktop::show_main(app);
    }));
    let builder = builder
        .manage(tailcat::TailcatState::default())
        .manage(hosting::HostState::default())
        .manage(lore_local::LocalWorkspaceState::default())
        .manage(lore_local::detection::LocalDetectionState::default())
        .manage(voice::VoiceState::default())
        .manage(recording::Recordings::default())
        .on_page_load(|webview, payload| {
            use tauri::Manager;
            // A document starting to load means the previous page is gone and
            // cannot stop its own microphone. Calls live in the main window: a
            // pop-out that opens must not end one.
            if ends_native_voice(webview.label(), payload.event()) {
                // Closing streams talks to the audio server; keep that off the main thread.
                let voice = webview.state::<voice::VoiceState>().inner().clone();
                std::thread::spawn(move || voice.shutdown("the page is loading a new document"));
                #[cfg(not(mobile))]
                discord_page::page_leaves();
            }
        })
        .plugin(own_page::never_show_files())
        .plugin(phone_share::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init());

    // Preserve the original desktop plugins without pulling desktop shell
    // behavior into mobile initialization. Register each plugin exactly once.
    // The shell plugin is left out on purpose: its page script takes every click
    // on a link for itself, and links are opened by `open_external_url`.
    #[cfg(not(mobile))]
    let builder = builder
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_log::Builder::new().level(log::LevelFilter::Info).build());

    #[cfg(target_os = "linux")]
    linux_window::start_with_gtk_frame(context.config_mut());

    builder
        .setup(|app| {
            #[cfg(all(mobile, debug_assertions))]
            app.handle().plugin(
                tauri_plugin_log::Builder::default()
                    .level(log::LevelFilter::Info)
                    .build(),
            )?;

            #[cfg(not(mobile))]
            desktop::setup(app)?;
            #[cfg(not(mobile))]
            updater::setup(app.handle())?;

            // The optional viewer self-test must never open a second native
            // window in a release build or on mobile.
            #[cfg(all(debug_assertions, not(mobile)))]
            if std::env::var("WABI_RUN_VIEWER_TEST").as_deref() == Ok("1") {
                std::thread::spawn(|| {
                    crate::viewer::dlog("DEBUG: thread spawned, building cube");
                    if let Ok(bytes) = crate::viewer::debug_cube_glb() {
                        if let Err(error) = crate::viewer::run_viewer(bytes) {
                            crate::viewer::dlog(&format!("DEBUG viewer test failed: {error:#}"));
                        }
                    } else {
                        crate::viewer::dlog("DEBUG: cube build failed");
                    }
                });
            }
            Ok(())
        })
        .invoke_handler(own_page::only_own_pages(tauri::generate_handler![
            native_language::set_native_language,
            secure_auth::secure_auth_get,
            secure_auth::secure_auth_set,
            secure_auth::secure_auth_delete,
            personal_planner::personal_planner_request,
            hosting::host_status,
            hosting::host_start,
            hosting::host_stop,
            hosting::host_restart,
            hosting::host_sharing,
            hosting::host_lan_addresses,
            hosting::host_account,
            hosting::host_invite,
            hosting::host_backup,
            hosting::host_restore,
            hosting::host_open_folder,
            hosting::host_quit,
            shell_commands::desktop_action,
            shell_commands::desktop_close_behavior,
            shell_commands::desktop_update,
            shell_commands::greet,
            shell_commands::get_platform,
            shell_commands::open_external_url,
            commands::open_model_viewer,
            pop_out::open_panel_window,
            discord_page::discord_there,
            discord_page::discord_engine,
            discord_page::discord_was_waited_for,
            discord_page::discord_start_again,
            discord_page::discord_open,
            discord_page::discord_place,
            discord_page::discord_hide,
            discord_page::discord_close,
            discord_page::discord_again,
            discord_page::discord_take_back,
            discord_page::discord_answer,
            discord_page::discord_news,
            recording::call_recording_start,
            recording::call_recording_append,
            recording::call_recording_end,
            game_screenshots::game_screenshots_folders,
            game_screenshots::game_screenshots_use,
            game_screenshots::game_screenshots_choose,
            game_screenshots::game_screenshots_new,
            game_screenshots::game_screenshots_read,
            phone_share::phone_share_waiting,
            phone_share::phone_media_pick,
            phone_share::phone_staged_read,
            phone_share::phone_staged_drop,
            phone_share::phone_share_begin,
            phone_share::phone_share_add,
            phone_share::phone_share_open,
            workspace_export::workspace_export_file,
            tailcat::tailcat_register_key,
            tailcat::tailcat_connect,
            tailcat::tailcat_disconnect,
            tailcat::tailcat_status,
            tailcat::tailcat_access_get,
            tailcat::tailcat_access_set,
            lore_local::lore_local_choose,
            lore_local::lore_local_restore,
            lore_local::lore_local_adopt,
            lore_local::lore_local_forget,
            lore_local::lore_local_scan,
            lore_local::lore_local_save_state,
            lore_local::lore_local_open,
            lore_local::lore_local_open_file,
            lore_local::lore_local_commit,
            lore_local::lore_local_publish,
            lore_local::lore_local_pull,
            lore_local::detection::lore_local_watch_poll,
            lore_local::detection::lore_local_watch_stop,
            voice::voice_capabilities,
            voice::voice_devices,
            voice::voice_capture_start,
            voice::voice_capture_stop,
            voice::voice_playback_start,
            voice::voice_push,
            voice::voice_remove_group,
            voice::voice_set_group_volume,
            voice::voice_set_deafened,
            voice::voice_poll,
            voice::voice_livekit_join,
            voice::voice_livekit_leave,
            voice::voice_livekit_set_muted,
            voice::voice_shutdown
        ]))
        .build(context)
        .expect("error while building tauri application")
        .run(|app, event| {
            #[cfg(target_os = "macos")]
            if matches!(&event, tauri::RunEvent::Reopen { .. }) {
                desktop::show_main(app);
            }
            if let tauri::RunEvent::ExitRequested { api, .. } = event {
                // Repeated quit requests must not bypass an in-progress drain.
                use std::sync::atomic::{AtomicU8, Ordering};
                static EXIT: AtomicU8 = AtomicU8::new(0);
                if EXIT.load(Ordering::SeqCst) != 2 {
                    api.prevent_exit();
                    if EXIT
                        .compare_exchange(0, 1, Ordering::SeqCst, Ordering::SeqCst)
                        .is_ok()
                    {
                        let app = app.clone();
                        tauri::async_runtime::spawn(async move {
                            #[cfg(target_os = "linux")]
                            discord_page::quit(&app);
                            hosting::shutdown(app.clone()).await;
                            use tauri::Manager;
                            if let Err(error) = tailcat::stop(&app.state::<tailcat::TailcatState>()) {
                                log::warn!("Tailcat shutdown failed: {error}");
                            }
                            EXIT.store(2, Ordering::SeqCst);
                            app.exit(0);
                        });
                    }
                }
            }
        });
}

fn ends_native_voice(label: &str, event: tauri::webview::PageLoadEvent) -> bool {
    label == "main" && event == tauri::webview::PageLoadEvent::Started
}

mod commands;
mod game_screenshots;
#[cfg(not(mobile))]
mod desktop;
mod discord_page;
#[cfg(target_os = "linux")]
mod linux_media;
#[cfg(target_os = "linux")]
mod linux_window;
mod native_language;
mod own_page;
mod pop_out;
#[cfg(not(mobile))]
mod updater;
#[cfg(not(mobile))]
mod lore_local;
#[cfg(mobile)]
#[path = "lore_local_mobile.rs"]
mod lore_local;
mod secure_auth;
mod recording;
mod shell_commands;
mod tailcat;
mod tailcat_access;
pub mod tailcat_proxy;
#[cfg(not(mobile))]
mod viewer;

mod hosting;
mod personal_planner;
mod phone_share;

mod voice;
mod workspace_export;

#[cfg(test)]
mod tests {
    use super::ends_native_voice;
    use tauri::webview::PageLoadEvent::{Finished, Started};

    #[test]
    fn only_a_new_page_in_the_main_window_ends_a_native_call() {
        assert!(ends_native_voice("main", Started));
        assert!(!ends_native_voice("main", Finished));
        assert!(!ends_native_voice("detached-channel-chat-1-2", Started));
    }
}
