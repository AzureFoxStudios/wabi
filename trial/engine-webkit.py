import gi, sys, json, threading, http.server
gi.require_version('Gtk','3.0'); gi.require_version('WebKit2','4.1')
from gi.repository import Gtk, GLib, WebKit2 as W
win=Gtk.Window(decorated=False); win.set_default_size(1200,800); v=W.WebView(); win.add(v); win.show_all(); win.move(100,50); v.load_uri(sys.argv[1])
class H(http.server.BaseHTTPRequestHandler):
    def do_POST(s):
        body=s.rfile.read(int(s.headers['content-length'])).decode(); done=threading.Event(); out={}
        def end(view,res):
            try: out['v']=view.evaluate_javascript_finish(res).to_string()
            except Exception as e: out['v']='ERR '+str(e)
            done.set()
        GLib.idle_add(lambda:(v.evaluate_javascript(body,-1,None,None,None,end),False)[1]); done.wait(20)
        s.send_response(200); s.end_headers(); s.wfile.write(out.get('v','').encode())
    def log_message(*a): pass
threading.Thread(target=http.server.HTTPServer(('127.0.0.1',9333),H).serve_forever,daemon=True).start(); Gtk.main()
