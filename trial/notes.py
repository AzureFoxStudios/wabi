# A desktop's notification service in small: shows what comes, and presses it.
from gi.repository import Gio, GLib
X='''<node><interface name="org.freedesktop.Notifications">
<method name="Notify"><arg type="s" direction="in"/><arg type="u" direction="in"/><arg type="s" direction="in"/><arg type="s" direction="in"/><arg type="s" direction="in"/><arg type="as" direction="in"/><arg type="a{sv}" direction="in"/><arg type="i" direction="in"/><arg type="u" direction="out"/></method>
<method name="GetCapabilities"><arg type="as" direction="out"/></method><method name="CloseNotification"><arg type="u" direction="in"/></method>
<method name="GetServerInformation"><arg type="s" direction="out"/><arg type="s" direction="out"/><arg type="s" direction="out"/><arg type="s" direction="out"/></method>
<signal name="ActionInvoked"><arg type="u"/><arg type="s"/></signal><signal name="NotificationClosed"><arg type="u"/><arg type="u"/></signal></interface></node>'''
def call(c,sender,path,iface,name,args,inv):
    if name=='Notify':
        a=args.unpack(); print('   NOTE',a[0],'|',a[3],'|',a[4],'|',a[5],flush=True); inv.return_value(GLib.Variant('(u)',(7,)))
        GLib.timeout_add(700,lambda:(c.emit_signal(None,path,iface,'ActionInvoked',GLib.Variant('(us)',(7,'default'))),print('   NOTE pressed',flush=True),False)[2])
    elif name=='GetCapabilities': inv.return_value(GLib.Variant('(as)',(['actions','body'],)))
    elif name=='GetServerInformation': inv.return_value(GLib.Variant('(ssss)',('small','wabi','1','1.2')))
    else: inv.return_value(None)
Gio.bus_own_name(Gio.BusType.SESSION,'org.freedesktop.Notifications',0,lambda c,n:c.register_object('/org/freedesktop/Notifications',Gio.DBusNodeInfo.new_for_xml(X).interfaces[0],call),None,lambda *_:print('no name'))
GLib.MainLoop().run()
