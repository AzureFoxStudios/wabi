"""Helpers for the front door tests: read compose files as text, and ask a real
Compose what it makes of them where one is installed."""

import json
import os
import pathlib
import re
import shutil
import subprocess

ROOT = pathlib.Path(__file__).resolve().parents[2]


def block(text: str, name: str, indent: int = 2) -> str:
    """The lines under `name:` at this indent, up to the next key at that level."""
    match = re.search(rf'(?m)^ {{{indent}}}{re.escape(name)}:.*\n((?:(?: {{{indent + 1},}}.*| *#.*)?\n)*)', text)
    if match is None:
        raise AssertionError(f'no {name} at indent {indent}')
    return '\n'.join(line for line in match.group(0).splitlines() if not line.strip().startswith('#')) + '\n'


def items(text: str) -> list:
    """The `- value` lines of a block, without their quotes."""
    return [m.strip().strip('"') for m in re.findall(r'(?m)^\s*- (.+)$', text)]


def compose_command() -> list | None:
    if shutil.which('docker') is None:
        return None
    found = subprocess.run(['docker', 'compose', 'version', '--short'], capture_output=True, text=True)
    numbers = re.match(r'v?(\d+)\.(\d+)\.(\d+)', found.stdout.strip())
    if found.returncode != 0 or numbers is None or tuple(map(int, numbers.groups())) < (2, 24, 4):
        return None
    return ['docker', 'compose']


def compose_config(folder: pathlib.Path, files: list, profiles=(), env_text: str = '', shell: dict | None = None):
    """(exit code, configuration or None, errors) of the repository's compose files
    in `folder`, with this .env. Starts nothing and needs no Docker daemon."""
    for name in files:
        shutil.copy(ROOT / name, folder / name)
    (folder / '.env').write_text(env_text)
    env = {k: v for k, v in os.environ.items() if not k.startswith(('WABI_', 'COMPOSE_', 'TURN_', 'CLOUDFLARE_'))}
    env.update(shell or {})
    command = compose_command() + [part for name in files for part in ('-f', name)]
    command += [part for name in profiles for part in ('--profile', name)]
    result = subprocess.run(command + ['config', '--format', 'json'], cwd=folder, env=env, capture_output=True, text=True)
    return result.returncode, json.loads(result.stdout) if result.returncode == 0 else None, result.stderr
