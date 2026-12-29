# Wabi Jam dock for Redot 26.3

Copy addons/wabi_jam into the addons folder of a trusted local project. Enable Wabi Jam under Project Settings → Plugins. Check the root shown in the dock. Paste a channel URL such as `https://example.invalid/?wabiNav=channel&channelId=ch_1` and link it for this session. Reload the plugin to change projects.

Paste a file link from a card, for example `https://example.invalid/?wabiNav=lore_file&channelId=ch_1&path=scenes%2FMain.tscn`. Open the scene and confirm the active tab before choosing Play current. Stop controls the editor's playing scene. Only open trusted projects because editor scripts can run when loading local resources. Matching URLs establish local scope only. No server is contacted or authenticated.

Select one node and choose Note selected node to add its path to the draft. Enter steps, expected and actual behavior, and relevant Output lines manually. The dock logs its own actions only. Capture saves a 2D editor viewport PNG under user://. Copy report copies text only. Review the draft and attach any image manually in Wabi. Drafts are temporary. No assigned task feed, upload, credential store, verified revision or build export is included.

## Verification

Run `REDOT=/absolute/path/to/redot bash integrations/redot/smoke.sh` on Linux. The test creates a disposable project, installs the plugin, exercises scene and report controls, rejects out-of-scope links and a symlink, plays a local scene and stops it. Redot 26.3 Linux x64 printed WABI_SCENE_OK and WABI_PLAY_OK. Headless shutdown still reported leaked renderer resources and ObjectDB instances. Visible viewport capture, clipboard contents, layout and live Wabi sharing require manual verification.
