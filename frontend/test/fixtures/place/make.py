"""Makes the test pictures and films for src/lib/privacy/placeInFile.test.ts: python3 make.py (Pillow 12, ffmpeg, ImageMagick, exiv2).

The place is invented: 0 degrees, 30 degrees west, in the middle of the Atlantic.
"""
import struct
import subprocess
from pathlib import Path

from PIL import Image, PngImagePlugin
from PIL.TiffImagePlugin import IFDRational as R

HERE = Path(__file__).parent
picture = Image.new("RGB", (48, 32))
picture.putdata([(x * 5, y * 7, (x * y) % 256) for y in range(32) for x in range(48)])

exif = Image.Exif()
exif[0x010E] = "Boat"  # title
exif[0x010F] = "Wabi"  # maker
exif[0x0110] = "Testphone 1"
exif[0x0112] = 6  # turned
exif[0x013B] = "Iris"  # artist
exif[0x013C] = "Iris' computer"
exif[0x8298] = "(c) Iris"
sub = exif.get_ifd(0x8769)
sub[0x9003] = "2026:12:30 12:00:00"
sub[0xA430] = "Owner Iris"
sub[0xA431] = "SERIAL-4711"
sub[0xA434] = "Testlens 28 mm"
sub[0x927C] = b"WABIMAKER\0 parked at 0 30W"
gps = exif.get_ifd(0x8825)
gps[1], gps[2] = "N", (R(0), R(0), R(1234, 100))
gps[3], gps[4] = "W", (R(30), R(0), R(5678, 100))
gps[27] = b"ASCII\0\0\0ATLANTIC"

xmp = b"""<?xpacket begin="\xef\xbb\xbf" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
<rdf:Description rdf:about="" xmlns:exif="http://ns.adobe.com/exif/1.0/" xmlns:dc="http://purl.org/dc/elements/1.1/"
 xmlns:photoshop="http://ns.adobe.com/photoshop/1.0/" xmlns:aux="http://ns.adobe.com/exif/1.0/aux/" xmlns:Iptc4xmpExt="http://iptc.org/std/Iptc4xmpExt/2008-02-29/"
 exif:GPSLatitude="0,0.2057N" exif:GPSLongitude='30,0.9463W' photoshop:City="ATLANTIC" aux:SerialNumber="SERIAL-4711" photoshop:Credit="Iris">
<dc:title><rdf:Alt><rdf:li xml:lang="x-default">Boat</rdf:li></rdf:Alt></dc:title>
<Iptc4xmpExt:LocationShown><rdf:Bag><rdf:li rdf:parseType="Resource"><Iptc4xmpExt:City>ATLANTIC</Iptc4xmpExt:City></rdf:li></rdf:Bag></Iptc4xmpExt:LocationShown>
</rdf:Description></rdf:RDF></x:xmpmeta>
<?xpacket end="w"?>"""

iptc = b"".join(struct.pack(">BBBH", 0x1C, 2, kind, len(words)) + words for kind, words in ((5, b"Boat"), (90, b"ATLANTIC"), (101, b"ATLANTIC"), (116, b"(c) Iris")))
adobe = b"Photoshop 3.0\x008BIM\x04\x04\0\0" + struct.pack(">I", len(iptc)) + iptc + b"\0" * (len(iptc) % 2)

picture.save(HERE / "photo.jpg", exif=exif, xmp=xmp, quality=80)
plain = (HERE / "photo.jpg").read_bytes()
(HERE / "photo.jpg").write_bytes(plain[:2] + b"\xff\xed" + struct.pack(">H", len(adobe) + 2) + adobe + plain[2:])
words = PngImagePlugin.PngInfo()
words.add_itxt("XML:com.adobe.xmp", xmp.decode())
words.add_text("Title", "Boat")
picture.save(HERE / "photo.png", exif=exif, pnginfo=words)
picture.save(HERE / "photo.webp", exif=exif, xmp=xmp, quality=80)
subprocess.run(["magick", str(HERE / "photo.jpg"), "-define", "png:exclude-chunks=eXIf", str(HERE / "raw-profiles.png")], check=True)
picture.save(HERE / "photo.tif", exif=exif)
subprocess.run(["exiv2", "-Mset Exif.GPSInfo.GPSLatitude 0/1 0/1 1234/100", "-Mset Exif.GPSInfo.GPSLongitude 30/1 0/1 5678/100", "-Mset Exif.Photo.BodySerialNumber SERIAL-4711", str(HERE / "photo.tif")], check=True)


def box(kind, *parts):
    body = b"".join(parts)
    return struct.pack(">I4s", len(body) + 8, kind) + body


def with_items(avif):
    """ffmpeg writes no Exif into an AVIF. A HEIC from a phone is built the same way: two more items in the same list."""
    boxes, at = {}, 0
    while at < len(avif):
        size, kind = struct.unpack_from(">I4s", avif, at)
        boxes[kind], at = avif[at:at + size], at + size
    inside, at = {}, 12
    while at < len(boxes[b"meta"]):
        size, kind = struct.unpack_from(">I4s", boxes[b"meta"], at)
        inside[kind], at = boxes[b"meta"][at:at + size], at + size
    pixels, tiff = boxes[b"mdat"][8:], exif.tobytes()[6:]
    bodies = [pixels, struct.pack(">I", 6) + b"Exif\0\0" + tiff, xmp]
    infos = [inside[b"iinf"][14:], box(b"infe", b"\x02\0\0\1", struct.pack(">HH", 2, 0), b"Exif\0"), box(b"infe", b"\x02\0\0\1", struct.pack(">HH", 3, 0), b"mime\0application/rdf+xml\0")]

    def meta(start):
        places, at = b"", start
        for number, body in enumerate(bodies, 1):
            places += struct.pack(">HHHII", number, 0, 1, at, len(body))
            at += len(body)
        return box(b"meta", b"\0" * 4, inside[b"hdlr"], inside[b"pitm"], box(b"iloc", b"\0\0\0\0\x44\0\0\3", places), box(b"iinf", b"\0" * 4, struct.pack(">H", 3), *infos), inside[b"iprp"])

    start = len(boxes[b"ftyp"]) + len(meta(0)) + 8
    return boxes[b"ftyp"] + meta(start) + box(b"mdat", *bodies)


subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-i", str(HERE / "photo.png"), "-c:v", "libaom-av1", "-still-picture", "1", "-frames:v", "1", "-pix_fmt", "yuv444p", "-fflags", "+bitexact", str(HERE / "photo.avif")], check=True)
(HERE / "photo.avif").write_bytes(with_items((HERE / "photo.avif").read_bytes()))

for name, extra in (("film.mp4", []), ("film.mov", []), ("film.3gp", []), ("keys.mov", ["-movflags", "use_metadata_tags"]), ("fast.mp4", ["-movflags", "+faststart"])):
    place = ["-metadata", "location=+00.0034-030.0158/", "-metadata", "title=Boat"]
    if name == "keys.mov":
        place = ["-metadata", "com.apple.quicktime.location.ISO6709=+00.0034-030.0158/", "-metadata", "com.apple.quicktime.model=Testphone 1"]
    subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=size=64x48:rate=5:duration=1", "-f", "lavfi", "-i", "sine=duration=1:sample_rate=16000",
                    "-c:v", "mpeg4", "-c:a", "aac", "-fflags", "+bitexact", *place, *extra, str(HERE / name)], check=True)
