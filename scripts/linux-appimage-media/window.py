#!/usr/bin/env python3
"""A window with the web engine out of an AppImage, or with the one of the system.

window.py VIDEO.webm    ENGINE=<folder with the app's libraries>, or nothing for the system's
                        SAID=<file> for what the engine and its helpers write themselves

Straight through ctypes: the bindings of a newer system do not fit an older engine. Started by smoke.sh.
"""
import ctypes as C, http.server, os, sys, threading

HERE = os.path.dirname(os.path.abspath(__file__))
if os.environ.get("SAID"):  # xvfb-run puts errors and output together
    os.dup2(os.open(os.environ["SAID"], os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600), 2)
FILES = {
    "/": ("text/html", b"<!doctype html><meta charset=utf-8><title>media</title><body><script src=/page.js></script>"),
    "/page.js": ("application/javascript", open(os.path.join(HERE, "page.js"), "rb").read()),
    "/video.webm": ("video/webm", open(sys.argv[1], "rb").read()),
}


class Files(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        kind, body = FILES.get(self.path, ("text/plain", b""))
        self.send_response(200 if self.path in FILES else 404)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *_):
        pass


server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Files)
threading.Thread(target=server.serve_forever, daemon=True).start()

ENGINE = os.environ.get("ENGINE", "")
P = C.c_void_p


def load(name):
    return C.CDLL(os.path.join(ENGINE, name) if ENGINE else name, mode=C.RTLD_GLOBAL)


def call(library, name, result, *kinds):
    function = getattr(library, name)
    function.restype, function.argtypes = result, kinds
    return function


glib, gobject, gtk, js, webkit = (load(n) for n in (
    "libglib-2.0.so.0", "libgobject-2.0.so.0", "libgtk-3.so.0", "libjavascriptcoregtk-4.1.so.0", "libwebkit2gtk-4.1.so.0"))
if not call(gtk, "gtk_init_check", C.c_int, P, P)(None, None):
    sys.exit("No screen: start it with xvfb-run")

manager = call(webkit, "webkit_user_content_manager_new", P)()
call(webkit, "webkit_user_content_manager_register_script_message_handler", C.c_int, P, C.c_char_p)(manager, b"probe")
view = call(webkit, "webkit_web_view_new_with_user_content_manager", P, P)(manager)
settings = call(webkit, "webkit_web_view_get_settings", P, P)(view)
for name in ("webgl", "webaudio", "media_stream"):
    call(webkit, f"webkit_settings_set_enable_{name}", None, P, C.c_int)(settings, 1)

connect = call(gobject, "g_signal_connect_data", C.c_ulong, P, C.c_char_p, P, P, P, C.c_int)
stop = call(gtk, "gtk_main_quit", None)
yes = call(webkit, "webkit_permission_request_allow", None, P)
value = call(webkit, "webkit_javascript_result_get_js_value", P, P)
words = call(js, "jsc_value_to_string", C.c_char_p, P)
SIGNAL = C.CFUNCTYPE(C.c_int, P, P, P)
end = "The page said nothing for two minutes"


@SIGNAL
def asked(_view, request, _data):
    yes(request)
    return 1


@SIGNAL
def heard(_manager, result, _data):
    global end
    text = words(value(result)).decode()
    print(text, flush=True)
    if text.startswith(("DONE", "MISSING the check")):
        end = "" if text == "DONE 0" else "Not everything works"
        stop()
    return 0


@SIGNAL
def died(_view, _reason, _data):
    global end
    end = "The page died"
    stop()
    return 0


@C.CFUNCTYPE(C.c_int, P)
def late(_data):
    stop()
    return 0


connect(view, b"permission-request", C.cast(asked, P), None, None, 0)
connect(manager, b"script-message-received::probe", C.cast(heard, P), None, None, 0)
connect(view, b"web-process-terminated", C.cast(died, P), None, None, 0)
window = call(gtk, "gtk_window_new", P, C.c_int)(0)
call(gtk, "gtk_container_add", None, P, P)(window, view)
call(gtk, "gtk_widget_show_all", None, P)(window)
version = (call(webkit, f"webkit_get_{part}_version", C.c_uint)() for part in ("major", "minor", "micro"))
print("WebKitGTK", ".".join(map(str, version)), "out of the app" if ENGINE else "of this system", flush=True)
call(webkit, "webkit_web_view_load_uri", None, P, C.c_char_p)(view, f"http://127.0.0.1:{server.server_address[1]}/".encode())
call(glib, "g_timeout_add_seconds", C.c_uint, C.c_uint, P, P)(120, C.cast(late, P), None)
call(gtk, "gtk_main", None)()
print(end or "Everything works", flush=True)
os._exit(1 if end else 0)
