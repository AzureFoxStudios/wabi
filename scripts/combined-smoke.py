"""Offline rehearsal using three pinned Git snapshots and two clean checkouts."""
import argparse
import base64
import hashlib
import json
from pathlib import Path
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]
PINS = {
    'rehearsal': '836e48b270d3537f12ab8f3427692bf1fe80142a',
    'asset': 'bfe917da2e472e1fcb554fa17e60bdcd85c435f1',
    'review': '589cd0fd5e4e248d65be5bfe316c1cfd805c4f88',
}


def digest(data):
    return hashlib.sha256(data).hexdigest()


def require(ok, label):
    if not ok:
        raise ValueError(label)


def blob(pin, path):
    return subprocess.check_output(['git', '--no-replace-objects', '--no-lazy-fetch',
                                    'show', PINS[pin] + ':' + path], cwd=ROOT)


def attach_lift(script, glb):
    # The pinned runner hashes three source files. Embed this tiny GLB so that
    # the combined build digest also covers the exact Blender output.
    ready = 'func _ready() -> void:'
    draw = 'texture.update(surface)'
    require(script.count(ready) == script.count(draw) == 1, 'Relay integration point changed')
    init = """var platform
var player

func _ready() -> void:
	var doc := GLTFDocument.new()
	var state := GLTFState.new()
	if doc.append_from_buffer(Marshalls.base64_to_raw("%s"), "", state) != OK:
		get_tree().quit(1)
		return
	var model := doc.generate_scene(state)
	add_child(model)
	platform = model.find_child("Lift", true, false)
	player = model.find_children("*", "AnimationPlayer", true, false)[0]
	player.callback_mode_process = AnimationMixer.ANIMATION_CALLBACK_MODE_PROCESS_MANUAL
	player.play("Rise")""" % base64.b64encode(glb).decode()
    marker = """player.seek(tick / 60.0, true)
	var height := roundi(platform.global_position.y * 20.0)
	surface.fill_rect(Rect2i(52, 18 - height, 8, 2), Color("#ff9900"))
	texture.update(surface)"""
    return script.replace(ready, init).replace(draw, marker)


def validate(folder, source):
    report = json.loads((folder / 'review.json').read_bytes())
    require(report['source'] == source, 'Unexpected game files')
    identity = dict(version=report['version'], source=source)
    build = digest(json.dumps(identity, separators=(',', ':')).encode())
    scene = 'res://Relay.tscn'
    frames = report['frames']
    require(report['synthetic'] and report['status']['ended'] and not report['status']['observers'], 'Session still active')
    require([f['tick'] for f in frames] == [0, 15, 18, 30, 45], 'Missing samples')
    for item in [report, *frames, *report['drafts']]:
        require(item['build'] == build and item['scene'] == scene, 'Unrelated scene or revision')
    ids = [f['evidence'] for f in frames]
    require(report['receipts'] == dict(gameplay=ids, rendering=ids), 'Reviewer mismatch')
    require([d['evidence'] for d in report['drafts']] == ids[2:4], 'Unlinked drafts')
    heights = []
    header = b'P6\n64 36\n255\n'
    for frame in frames:
        name = 'tick-%d.ppm' % frame['tick']
        image = (folder / name).read_bytes()
        require(frame['file'] == name and digest(image) == frame['sha256'], 'Changed sample')
        require(image.startswith(header) and len(image) == len(header) + 6912, 'Unexpected frame format')
        pixels = image[len(header):]
        sample = {k: frame[k] for k in ('project', 'scene', 'build', 'tick', 'ms', 'score', 'pickup', 'x', 'warning')}
        sample['pixels'] = base64.b64encode(pixels).decode()
        require(digest(json.dumps(sample, separators=(',', ':')).encode()) == frame['evidence'], 'Changed evidence ID')
        rows = [y for y in range(36) if pixels[(y*64+52)*3:(y*64+60)*3] == bytes.fromhex('ff9900') * 8]
        y = 18 - round(frame['tick'] / 3)
        require(rows == [y, y+1], 'Lift pose missing at tick %d' % frame['tick'])
        heights.append((18-y) / 20)
    return dict(build=build, scene=scene, heights_metres=heights, review_sha256=digest((folder / 'review.json').read_bytes()))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--consent-fixture', required=True, action='store_true')
    for name in ['sync', 'dock', 'output']:
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    require(not args.output.exists(), 'Choose a new evidence directory')
    with tempfile.TemporaryDirectory(prefix='wabi-combined-') as temp:
        work = Path(temp)
        for pin, prefix, files in [
            ('rehearsal', 'scripts/', ['redot-rehearsal.sh']),
            ('asset', 'scripts/redot-asset/', ['check.sh', 'make.py', 'verify.gd']),
            ('review', 'scripts/playtest-evidence/', ['run.mjs', 'reviewer.mjs', 'session.mjs',
                'game/project.godot', 'game/Relay.tscn', 'game/relay.gd']),
        ]:
            for name in files:
                target = work / name
                target.parent.mkdir(exist_ok=True)
                target.write_bytes(blob(pin, prefix + name))
        subprocess.run(['bash', work/'redot-rehearsal.sh', args.sync, args.dock], check=True)
        subprocess.run(['bash', work/'check.sh', work/'Lift.glb'], check=True)
        glb = (work/'Lift.glb').read_bytes()
        require(glb == blob('asset', 'scripts/redot-asset/Lift.glb'), 'Generated GLB differs from fixture')
        script = work/'game/relay.gd'
        script.write_text(attach_lift(script.read_text(), glb))
        source = {name: digest((work/'game'/name).read_bytes()) for name in ['project.godot', 'Relay.tscn', 'relay.gd']}
        subprocess.run(['node', work/'run.mjs', '--consent-fixture', args.output], check=True)
        result = validate(args.output, source)
        trees = {key: subprocess.check_output(['git', '-C', directory, 'rev-parse', 'HEAD^{tree}'],
                                              text=True).strip()
                 for key, directory in [('sync', args.sync), ('dock', args.dock)]}
        result.update(pins=PINS, trees=trees, asset_sha256=digest(glb), harness_sha256=digest(Path(__file__).read_bytes()))
        (args.output/'combined.json').write_text(json.dumps(result, indent=2) + '\n')
        print('COMBINED_SMOKE_OK', result)


if __name__ == '__main__':
    main()
