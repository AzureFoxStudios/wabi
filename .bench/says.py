# Writes down what a script inside KWin says.
from gi.repository import Gio, GLib
X='<node><interface name="org.panel.Lab"><method name="Say"><arg type="s" direction="in"/></method></interface></node>'
def call(c,sender,path,iface,name,args,inv):
    with open('/tmp/kwin-says','a') as f: f.write(args.unpack()[0]+'\n')
    inv.return_value(None)
Gio.bus_own_name(Gio.BusType.SESSION,'org.panel.Lab',0,lambda c,n:c.register_object('/',Gio.DBusNodeInfo.new_for_xml(X).interfaces[0],call),None,None)
GLib.MainLoop().run()
