#!/usr/bin/env bash
sudo apt-get install -y xclip libnss3 libnss3-tools libgbm1 libasound2t64 x11-utils openssl > /dev/null; sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0 > /dev/null
curl -sSL -o e.zip https://github.com/electron/electron/releases/download/v45.8.3/electron-v45.8.3-linux-x64.zip; mkdir e && unzip -q e.zip -d e
mkdir cert && cd cert && openssl req -x509 -newkey rsa:2048 -nodes -keyout s.key -out s.crt -subj /CN=localhost -days 2 2> /dev/null
openssl req -x509 -newkey rsa:2048 -nodes -keyout c.key -out c.crt -subj "/CN=A Made Up Person" -addext extendedKeyUsage=clientAuth -days 2 2> /dev/null; openssl pkcs12 -export -inkey c.key -in c.crt -name me -passout pass: -out c.p12
mkdir -p ~/.pki/nssdb; certutil -N -d sql:$HOME/.pki/nssdb --empty-password; pk12util -i c.p12 -d sql:$HOME/.pki/nssdb -W ""; cd ..
cp -r src-tauri/discord-page now; cp -r now before; cp trial/old-main.js before/main.js
# Every kill is said, and 0 is never really sent: it would end this machine's own work.
python3 - <<'P'
for f in ('before','now'):
    p=f+'/main.js'; s=open(p).read(); n=s.count('process.kill('); assert n==1,n
    s=s.replace('process.kill(','kill_(')+"\nfunction kill_(n, how) { console.error('KILL ' + n + '.'); if (n > 0) try { process.kill(n, how); } catch (e) { console.error('KILL THREW'); } }\n"; open(p,'w').write(s)
P
for f in before now; do echo "== $f" | tee -a "$1/guard.txt"
  ONLY_D=1 timeout 900 xvfb-run -a -s "-screen 0 1400x900x24" dbus-run-session -- bash -c 'openbox > /dev/null 2>&1 & sleep 1; D=$(mktemp -d); XDG_SESSION_TYPE=x11 WAYLAND_DISPLAY= node trial/guard.mjs e/electron "$PWD/$1" "$D" "$0" "$1"' "$1" $f 2>&1 | tee -a "$1/guard.txt"; done
