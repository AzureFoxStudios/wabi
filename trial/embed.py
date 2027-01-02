import gi, ctypes as C, json, os, subprocess, sys, threading, time, http.server, signal
gi.require_version('Gtk','3.0'); gi.require_version('WebKit2','4.1'); gi.require_version('GdkX11','3.0')
from gi.repository import Gtk, GLib, Gdk, GdkX11, WebKit2 as W
exec(open('trial/paste.py').read().split("srv=")[0].split("PAGE=b'''")[1].join(["PAGE=b'''",""])) if False else None
src=open('trial/paste.py').read(); PAGE=src.split("PAGE=b'''")[1].split("'''")[0].encode()
shots=sys.argv[1]; L=75 # top bar
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(s): s.send_response(200); s.send_header('content-type','text/html'); s.end_headers(); s.wfile.write(PAGE)
    def log_message(*a): pass
srv=http.server.HTTPServer(('127.0.0.1',0),H); threading.Thread(target=srv.serve_forever,daemon=True).start()
X=C.CDLL('libX11.so.6'); Xext=C.CDLL('libXext.so.6'); X.XOpenDisplay.restype=C.c_void_p
for f in ('XCreateSimpleWindow',): getattr(X,f).restype=C.c_ulong
X.XCreateSimpleWindow.argtypes=[C.c_void_p,C.c_ulong,C.c_int,C.c_int,C.c_uint,C.c_uint,C.c_uint,C.c_ulong,C.c_ulong]
X.XReparentWindow.argtypes=[C.c_void_p,C.c_ulong,C.c_ulong,C.c_int,C.c_int]
X.XMoveResizeWindow.argtypes=[C.c_void_p,C.c_ulong,C.c_int,C.c_int,C.c_uint,C.c_uint]
for f in ('XMapWindow','XUnmapWindow','XRaiseWindow','XDestroyWindow'): getattr(X,f).argtypes=[C.c_void_p,C.c_ulong]
X.XSetInputFocus.argtypes=[C.c_void_p,C.c_ulong,C.c_int,C.c_ulong]; X.XSync.argtypes=[C.c_void_p,C.c_int]; X.XGetInputFocus.argtypes=[C.c_void_p,C.POINTER(C.c_ulong),C.POINTER(C.c_int)]
class R(C.Structure): _fields_=[('x',C.c_short),('y',C.c_short),('w',C.c_ushort),('h',C.c_ushort)]
Xext.XShapeCombineRectangles.argtypes=[C.c_void_p,C.c_ulong,C.c_int,C.c_int,C.c_int,C.POINTER(R),C.c_int,C.c_int,C.c_int]
ERR=C.CFUNCTYPE(C.c_int,C.c_void_p,C.c_void_p); eh=ERR(lambda d,e:print('   X error') or 0); X.XSetErrorHandler(eh)
d=X.XOpenDisplay(None)
win=Gtk.Window(title='Wabi stand-in'); win.set_default_size(1200,800); v=W.WebView(); win.add(v)
v.load_html('''<body style="background:#123;color:#fff;font:20px sans-serif;margin:0"><input id=i style="position:fixed;left:4px;top:200px;width:70px"><button id=b style="position:fixed;left:150px;top:500px;width:200px;height:60px" onclick="document.title='hit '+(++n)">A menu of Wabi's</button><script>n=0;i.oninput=()=>document.title='wabi typed '+i.value</script>''',None)
v.connect('notify::title',lambda *_:print('   wabi:',v.get_title(),flush=True)); win.connect('focus-in-event',lambda *_:print('   gtk focus in',flush=True)); win.connect('focus-out-event',lambda *_:print('   gtk focus out',flush=True))
win.show_all()
def x(*a): subprocess.run(['xdotool',*map(str,a)],check=False)
def gui(f):
    e=threading.Event(); GLib.idle_add(lambda:(f(),e.set(),False)[2]); e.wait()
def shot(n): subprocess.run(['python3','trial/shot.py',f'{shots}/{n}.png'] if os.environ.get('WAYLAND_DISPLAY') else ['import','-window','root',f'{shots}/{n}.png'])
got={}
def go():
    os.makedirs(shots+'/../../profile',exist_ok=True)
    time.sleep(3); o={}; gui(lambda:o.update(p=win.get_window().get_origin(),top=win.get_window().get_xid())); ox,oy=o['p'][-2:]; top=o['top']; print('host',hex(top),ox,oy,flush=True)
    t0=time.time(); p=subprocess.Popen(['electron/electron','--ozone-platform=x11',*os.environ.get('EARGS','').split(),'loud',json.dumps(dict(folder=shots+'/../../profile',downloads=shots,start='https://discord.com/login',version='0.8.0'))],stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=open(f'{shots}/electron.log','w'),text=True,bufsize=1)
    def read():
        for l in p.stdout:
            print('   helper:',l.strip()[:200],flush=True)
            try: m=json.loads(l)
            except Exception: continue
            got.update(m); got['xid']=m.get('window',got.get('xid')) or got.pop('xid',None)
            if 'pressed' in m: X.XSetInputFocus(d,E(),1,0); X.XSync(d,0)
    threading.Thread(target=read,daemon=True).start()
    E=lambda:got['xid']
    while not got.get('xid'): time.sleep(.05)
    tell=lambda **k:(p.stdin.write(json.dumps(k)+'\n'),p.stdin.flush())
    w,h=1116,800
    F=X.XCreateSimpleWindow(d,top,84,0,w,h,0,0,0x1c1c1f)
    X.XReparentWindow(d,E(),F,0,0); X.XMoveResizeWindow(d,E(),0,0,w,h); X.XMapWindow(d,F); X.XSync(d,0); tell(show=True); print('in place after',round(time.time()-t0,2),'s',flush=True)
    time.sleep(12); X.XMoveResizeWindow(d,E(),0,0,w,h); X.XSync(d,0); time.sleep(1); shot('e1-inside')
    at=lambda px,py,b=1:(x('mousemove',ox+px,oy+py),time.sleep(.2),x('click',b),time.sleep(.5))
    at(84+w//2-170,374); x('type','typed inside'); time.sleep(.8); shot('e2-typed')
    if os.environ.get('GAP'):
        subprocess.run(['bun','trial/cdp.mjs','https://discord.com','"GAP '+os.environ['GAP']+' "+innerWidth+"x"+innerHeight+" of 1116x800, "+matchMedia("(prefers-color-scheme: dark)").matches+" typed "+[...document.querySelectorAll("input")].map(i=>i.type=="password"?"":i.value).join()']); X.XMoveResizeWindow(d,E(),0,0,900,600); X.XSync(d,0); time.sleep(2)
        subprocess.run(['bun','trial/cdp.mjs','https://discord.com','"GAP smaller "+innerWidth+"x"+innerHeight+" of 900x600"']); shot('e2b'); p.stdin.close(); p.wait(10); gui(Gtk.main_quit); return
    print('== Wabi again'); x('mousemove',ox+40,oy+212); x('click',1); time.sleep(.4)
    gui(lambda:(v.grab_focus(),win.get_window().focus(GdkX11.x11_get_server_time(win.get_window())))); time.sleep(.4); x('type','abc'); time.sleep(.8)
    print('== a hole for a menu'); rs=(R*4)(R(0,0,w,480),R(0,480,40,100),R(300,480,w-300,100),R(0,580,w,h-580)); Xext.XShapeCombineRectangles(d,F,0,0,0,rs,4,0,0); X.XSync(d,0); time.sleep(.5); shot('e3-hole'); at(250,530)
    full=(R*1)(R(0,0,w,h)); Xext.XShapeCombineRectangles(d,F,0,0,0,full,1,0,0); none=(R*1)(R(0,0,0,0)); Xext.XShapeCombineRectangles(d,F,2,0,0,none,0,0,0); X.XSync(d,0); time.sleep(.3)
    print('== takes no clicks, seen whole'); at(250,530); Xext.XShapeCombineRectangles(d,F,2,0,0,full,1,0,0)
    print('== smaller'); gui(lambda:win.resize(900,650)); time.sleep(.5); w,h=816,650; X.XMoveResizeWindow(d,F,84,0,w,h); X.XMoveResizeWindow(d,E(),0,0,w,h); full[0]=R(0,0,w,h); Xext.XShapeCombineRectangles(d,F,0,0,0,full,1,0,0); Xext.XShapeCombineRectangles(d,F,2,0,0,full,1,0,0); X.XSync(d,0); time.sleep(2); shot('e4-smaller')
    print('== hidden and back'); X.XUnmapWindow(d,F); X.XSync(d,0); time.sleep(1); shot('e5-hidden'); X.XMapWindow(d,F); X.XSync(d,0); time.sleep(.6); shot('e6-back')
    print('== paste'); subprocess.run(['convert','-size','300x200','plasma:red-blue',f'{shots}/clip.png']); tell(go=f'http://127.0.0.1:{srv.server_port}/'); time.sleep(3)
    for kind,data in (('UTF8_STRING',b'hello from outside'),('image/png',open(f'{shots}/clip.png','rb').read())):
        subprocess.Popen(['xclip','-selection','clipboard','-t',kind],stdin=subprocess.PIPE,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL).communicate(data); time.sleep(.4); at(84+200,100); x('key','ctrl+v'); time.sleep(1)
    at(84+200,40,3); time.sleep(.6); shot('e7-context-menu'); x('key','Escape')
    print('== a file let go over it'); tell(drop=dict(files=[os.path.abspath(f'{shots}/clip.png')],x=200,y=100)); time.sleep(1.5)
    print('== choosing a screen'); tell(go='https://discord.com/login'); time.sleep(8)
    ask=subprocess.Popen(['bun','trial/cdp.mjs','https://discord.com','navigator.mediaDevices.getDisplayMedia({video:true}).then(s=>{const t=s.getVideoTracks()[0];const l=t.label+" "+JSON.stringify(t.getSettings());t.stop();return l},e=>"NO "+e)']); time.sleep(4); shot('e9-picker')
    found=subprocess.run(['xdotool','search','--name','What do you want'],capture_output=True,text=True).stdout.split(); print('picker',found)
    if found:
        g=dict(l.split('=') for l in subprocess.run(['xdotool','getwindowgeometry','--shell',found[-1]],capture_output=True,text=True).stdout.split()); x('mousemove',int(g['X'])+120,int(g['Y'])+90); time.sleep(.3); x('click',1)
    ask.wait(25); time.sleep(.5); shot('e10-after')
    print('== a notification, Discord behind'); X.XUnmapWindow(d,F); X.XSync(d,0); tell(hide=True); time.sleep(1)
    subprocess.run(['bun','trial/cdp.mjs','https://discord.com','Notification.requestPermission().then(p=>{const n=new Notification("Mira",{body:"see you at eight"});window.__n=n;n.onclick=()=>{window.__c=1;window.focus()};return p})']); time.sleep(3)
    subprocess.run(['bun','trial/cdp.mjs','https://discord.com','"clicked "+window.__c+" "+document.visibilityState'])
    print('== helper ends with its pipe'); p.stdin.close(); print('code',p.wait(10)); time.sleep(.5); shot('e8-gone'); at(40,212); x('type','z'); time.sleep(.5); gui(Gtk.main_quit)
def safe():
    try: go()
    except BaseException as e: import traceback; traceback.print_exc(); shot('e99'); os._exit(1)
threading.Thread(target=safe,daemon=True).start(); Gtk.main()
