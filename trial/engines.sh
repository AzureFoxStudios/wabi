sudo apt-get install -y gir1.2-webkit2-4.1 libnss3 libgtk-3-0 libgbm1 libgtkglext1 > /dev/null 2>&1 || sudo apt-get install -y gir1.2-webkit2-4.1 libnss3 libgbm1 > /dev/null
npm i -g bun > /dev/null 2>&1
mkdir electron cef
curl -sLo e.zip https://github.com/electron/electron/releases/download/v45.8.3/electron-v45.8.3-linux-x64.zip; echo "274b637d90afc70e027efac2423161769b4ccc953c3af248d0287af6e6fe5d4c  e.zip" | sha256sum -c && unzip -q e.zip -d electron; du -sm electron
curl -sLo c.tar.bz2 "https://cef-builds.spotifycdn.com/cef_binary_158.0.7%2Bg8900448%2Bchromium-158.0.8127.108_linux64_client.tar.bz2"; echo "bb92ffd023bc4720e39f75a9fb3a4773dc4d6865  c.tar.bz2" | sha1sum -c && tar xjf c.tar.bz2 -C cef --strip-components=1; du -sm cef; ls cef cef/Release
nproc; exec xvfb-run -a -s "-screen 0 1400x900x24" dbus-run-session -- bash -c 'openbox & sleep 1; bun trial/engines.mjs "$1"' _ "$1"
