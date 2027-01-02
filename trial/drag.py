# A small window with a file to drag out of it, on top of everything. drag.py FILE X Y
import sys, gi
gi.require_version('Gtk','3.0')
from gi.repository import Gtk, Gdk, Gio
w=Gtk.Window(title='drag me'); w.set_default_size(120,80); w.set_keep_above(True); w.move(int(sys.argv[2]),int(sys.argv[3]))
b=Gtk.EventBox(); b.add(Gtk.Label(label='a file')); w.add(b)
b.drag_source_set(Gdk.ModifierType.BUTTON1_MASK,[Gtk.TargetEntry.new('text/uri-list',0,0)],Gdk.DragAction.COPY)
b.connect('drag-data-get',lambda _,c,d,i,t:d.set_uris([Gio.File.new_for_path(sys.argv[1]).get_uri()]))
b.connect('drag-end',lambda *_:print('drag ended',flush=True))
w.connect('destroy',Gtk.main_quit); w.show_all(); Gtk.main()
