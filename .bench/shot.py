import os, sys, time, gi
from gi.repository import Gio, GLib
from PIL import Image
bus = Gio.bus_get_sync(Gio.BusType.SESSION)
def shot(path):
    r, w = os.pipe()
    fds = Gio.UnixFDList.new(); i = fds.append(w); os.close(w)
    out = bus.call_with_unix_fd_list_sync('org.kde.KWin', '/org/kde/KWin/ScreenShot2', 'org.kde.KWin.ScreenShot2', 'CaptureActiveScreen',
        GLib.Variant('(a{sv}h)', ({}, i)), None, 0, 8000, fds)[0].unpack()[0]
    del fds
    data = b''
    want = out['stride'] * out['height']
    while len(data) < want:
        b = os.read(r, 1 << 20)
        if not b: break
        data += b
    os.close(r)
    Image.frombuffer('RGBA', (out['width'], out['height']), data, 'raw', 'BGRA', out['stride'], 1).convert('RGB').save(path)
shot(sys.argv[1])
