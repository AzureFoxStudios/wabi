S=$1; sudo apt-get install -y xclip gir1.2-webkit2-4.1 python3-pil gir1.2-glib-2.0 libnss3 libgbm1 kwin-wayland xwayland picom > /dev/null
npm i -g bun > /dev/null 2>&1; export EARGS=--remote-debugging-port=9222; mkdir electron; curl -sLo e.zip https://github.com/electron/electron/releases/download/v45.8.3/electron-v45.8.3-linux-x64.zip; unzip -q e.zip -d electron
sudo sysctl kernel.apparmor_restrict_unprivileged_userns; echo "--- sandboxed, as the system comes"; timeout 20 xvfb-run -a electron/electron src-tauri/discord-page '{"folder":"/tmp/p0","downloads":"/tmp","start":"about:blank","version":"0"}' < /dev/null 2>&1 | head -5
sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0
cp -r src-tauri/discord-page loud; cat >> loud/main.js <<'L'
app.on('browser-window-created', (_, w) => { for (const e of ['focus', 'blur', 'show', 'hide', 'always-on-top-changed', 'restore']) w.on(e, () => say({ LOUD: 'window ' + e })); for (const e of ['focus', 'blur', '-activate', 'activate', '-focus-change']) w.webContents.on(e, () => say({ LOUD: 'page ' + e })); });
L
cp loud/main.js base.js
for how in now frame transparent; do export GAP=$how KEEP=$S; S=$KEEP/$how; cp base.js loud/main.js
[ $how = frame ] && sed -i 's/frame: false, hasShadow: false, roundedCorners: false,/frame: true,/' loud/main.js
[ $how = transparent ] && sed -i 's/frame: false,/frame: false, transparent: true,/' loud/main.js
grep -c "frame: true\|transparent: true" loud/main.js
mkdir -p $S/x11 $S/kde; export GDK_BACKEND=x11
[ -n "${KDE_ONLY-}" ] || xvfb-run -a -s "-screen 0 1400x900x24" dbus-run-session -- bash -c 'openbox & picom --backend xrender --shadow > /dev/null 2>&1 & sleep 2; python3 trial/notes.py & python3 trial/embed.py "$1"' _ $S/x11
echo "######## KDE, Wayland, through XWayland"
export XDG_RUNTIME_DIR=$(mktemp -d) XDG_SESSION_TYPE=wayland XDG_CURRENT_DESKTOP=KDE KWIN_SCREENSHOT_NO_PERMISSION_CHECKS=1 LIBGL_ALWAYS_SOFTWARE=1 XWAYLAND_NO_GLAMOR=1; chmod 700 $XDG_RUNTIME_DIR; cp /usr/bin/kwin_wayland /tmp/kwin_wayland
timeout 150 dbus-run-session -- bash -c '/tmp/kwin_wayland --virtual --no-lockscreen --xwayland --width 1400 --height 900 > "$1/kwin.txt" 2>&1 & k=$!; sleep 6; export WAYLAND_DISPLAY=wayland-0 DISPLAY=$(ls /tmp/.X11-unix | sed "s/X/:/" | tail -1); echo "display $DISPLAY"; grep -i xauth $1/kwin.txt; for a in $XDG_RUNTIME_DIR/xauth_*; do export XAUTHORITY=$a; done; python3 trial/notes.py & python3 trial/embed.py "$1"; kill $k' _ $S/kde
S=$KEEP; unset WAYLAND_DISPLAY DISPLAY XAUTHORITY; done
