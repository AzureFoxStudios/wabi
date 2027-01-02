# The same surface as the app's, without the app: what gets through from the clipboard. paste.py SHOTS
import gi, http.server, os, subprocess, sys, threading, time
gi.require_version('Gtk','3.0'); gi.require_version('WebKit2','4.1')
from gi.repository import Gtk, GLib, WebKit2 as W, Gdk
shots=sys.argv[1]; os.makedirs(shots,exist_ok=True)
print('WebKitGTK',W.get_major_version(),W.get_minor_version(),W.get_micro_version(),flush=True)
PAGE=b'''<!doctype html><title>start</title><style>*{margin:0}body>*{position:absolute;left:20px;width:400px;height:40px}</style>
<textarea id=t style="top:20px"></textarea><div id=e contenteditable style="top:80px;background:#ddd"></div>
<button id=r style="top:140px">readText</button><button id=i style="top:200px">read</button><button id=x style="top:260px">execCommand</button><textarea id=y style="top:320px"></textarea>
<script>let n=0;const say=(s)=>{document.title=(++n)+' '+s};
addEventListener('paste',(ev)=>{const d=ev.clipboardData;say('paste in '+ev.target.id+' types='+[...d.types]+' files='+[...d.files].map(f=>f.type+':'+f.size)+' items='+[...d.items].map(f=>f.kind+':'+f.type)+' text='+d.getData('text/plain'))},true);
addEventListener('dragover',e=>e.preventDefault());addEventListener('drop',e=>{e.preventDefault();say('drop '+[...e.dataTransfer.files].map(f=>f.name+':'+f.type+':'+f.size))});
r.onclick=()=>navigator.clipboard.readText().then(t=>say('readText '+t),e=>say('readText NO '+e));
i.onclick=()=>navigator.clipboard.read().then(async l=>say('read '+(await Promise.all(l.map(async c=>c.types+'='+(await Promise.all(c.types.map(async t=>(await c.getType(t)).size))))))),e=>say('read NO '+e));
x.onclick=()=>{y.focus();say('execCommand '+document.execCommand('paste')+' got '+y.value)};
setTimeout(()=>navigator.clipboard.readText().then(t=>say('UNASKED '+t),e=>say('unasked NO '+e)),1500);</script>'''
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(s): s.send_response(200); s.send_header('content-type','text/html'); s.end_headers(); s.wfile.write(PAGE)
    def log_message(*a): pass
srv=http.server.HTTPServer(('127.0.0.1',0),H); threading.Thread(target=srv.serve_forever,daemon=True).start()
url=f'http://127.0.0.1:{srv.server_port}/'
win=Gtk.Window(); win.set_default_size(1200,800); over=Gtk.Overlay(); win.add(over)
under=W.WebView(); under.load_html('<body style="background:#123">',None); over.add(under)
box=Gtk.Box(); view=W.WebView(); box.pack_start(view,True,True,0); over.add_overlay(box); box.set_margin_start(84)
mode={'allow':False}
def asked(v,r):
    name=r.__gtype__.name; print('   asked:',name,'allow' if mode['allow'] else 'deny',flush=True)
    r.allow() if mode['allow'] and 'Clipboard' in name else r.deny(); return True
view.connect('permission-request',asked)
view.connect('notify::title',lambda v,_:print('   page:',v.get_title(),flush=True))
win.show_all()
def x(*a): subprocess.run(['xdotool',*map(str,a)],check=False)
def gui(f):
    done=threading.Event(); GLib.idle_add(lambda:(f(),done.set(),False)[2]); done.wait()
def shot(n): subprocess.run(['import','-window','root',f'{shots}/{n}.png'])
def clip(kind,data):
    subprocess.Popen(['xclip','-selection','clipboard','-t',kind],stdin=subprocess.PIPE,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL).communicate(data); time.sleep(.4)
def at(px,py,b=1): x('mousemove',ox+84+px,oy+py); time.sleep(.15); x('click',b); time.sleep(.5)
def go():
    global ox,oy
    time.sleep(3); p={}
    gui(lambda:p.update(o=win.get_window().get_origin())); ox,oy=p['o'][-2:]; print('window at',ox,oy)
    subprocess.run(['convert','-size','300x200','plasma:red-blue',f'{shots}/clip.png']); png=open(f'{shots}/clip.png','rb').read()
    sets=[('text','UTF8_STRING',b'hello from outside'),('png','image/png',png),('file','text/uri-list',f'file://{os.path.abspath(shots)}/clip.png\r\n'.encode())]
    for allow in (False,True):
        mode['allow']=allow
        for label,kind,data in sets:
            print(f'== {label}, clipboard request {"allowed" if allow else "denied"}',flush=True); clip(kind,data)
            gui(lambda:view.load_uri(url)); time.sleep(3)
            for name,y in (('textarea',40),('editable',100)): at(200,y); x('key','ctrl+v'); time.sleep(.8)
            for y in (160,220,280): at(200,y); time.sleep(.8)
    print('== the sign-in page',flush=True); clip('UTF8_STRING',b'nobody@example.invalid')
    gui(lambda:view.load_uri('https://discord.com/login')); time.sleep(14); shot('1-before')
    w,h=1116,800; at(w//2-170,374); x('key','ctrl+v'); time.sleep(1); shot('2-ctrl-v')
    x('key','ctrl+a'); x('key','BackSpace'); at(w//2-170,374,3); time.sleep(1); shot('3-right-click')
    for _ in range(12): pass
    gui(Gtk.main_quit)
threading.Thread(target=go,daemon=True).start(); Gtk.main()
