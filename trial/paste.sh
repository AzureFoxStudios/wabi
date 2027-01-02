sudo apt-get install -y xclip gir1.2-webkit2-4.1 > /dev/null
exec xvfb-run -a -s "-screen 0 1400x900x24" dbus-run-session -- bash -c 'openbox & sleep 1; python3 trial/paste.py "$1"' _ "$1"
