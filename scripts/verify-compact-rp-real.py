#!/usr/bin/env python3
"""Live /compact against the real profile (fresh session): does the fork child get asked?

Home and DSH_HOME stay real (the fixture host never produced a fork child), the
workspace is a synthetic one under /tmp, and the TUI is started in a pty without
`--resume`. The caller parks ~/.dsh-tui state files for the duration.
"""
import glob
import importlib.util
import json
import os
import pty
import signal
import subprocess
import sys

def size_pty(fd):
    """Даёт PTY окно: у openpty() размер 0x0, и TUI рисует в минимальную
    ширину, где строка компакции теряет деталь (просьба о контрольной точке
    не попадала на экран именно поэтому)."""
    import fcntl, struct, termios
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', 40, 120, 0, 0))
import time

FORK = '/Users/username/Docs/dsh-tui-fork'
spec = importlib.util.spec_from_file_location('probe', os.path.join(FORK, 'scripts', 'verify-compact-rp-live.py'))
probe = importlib.util.module_from_spec(spec)
spec.loader.exec_module(probe)

HOME = os.path.expanduser('~')
WS = '/tmp/rp-live-real'
BOOT = os.environ.get('DSH_PROBE_BOOT') or os.path.expanduser('~/.dsh/runtime/current/boot.mjs')
print(f'boot: {BOOT}', flush=True)
os.makedirs(os.path.join(WS, '.dev', 'demo'), exist_ok=True)
open(os.path.join(WS, '.dev', 'demo', 'tasks.md'), 'w').write('# Tasks: demo\n\n- [ ] T1: synthetic plan for the live probe\n')
open(os.path.join(WS, '.dev', 'demo', 'context.md'), 'w').write('# Context: demo\n\nSynthetic workspace; the probe deletes it.\n')

env = {**os.environ, 'TERM': 'xterm-256color',
       'DSH_TUI_RP_CHECKPOINT_MS': '6000', 'DSH_TUI_RP_HANG_MS': '120000'}
master, slave = pty.openpty()
size_pty(slave)
proc = subprocess.Popen(['node', BOOT], cwd=WS, env=env, stdin=slave, stdout=slave, stderr=slave, preexec_fn=os.setsid)
os.close(slave)

screen = ''
sessions_dir = os.path.join(HOME, '.dsh', 'sessions', '--tmp-rp-live-real--')
try:
    ready, screen = probe.wait_for(master, screen, '❯', 60)
    print('PASS: composer' if ready else 'FAIL: composer')
    if not ready:
        print(probe.plain(screen)[-2000:])
        raise SystemExit(1)
    os.write(master, b'/compact\n')
    stage, screen = probe.wait_for(master, screen, 'restruct-plan', 30)
    print('PASS: restruct-plan stage' if stage else 'FAIL: restruct-plan stage')

    deadline = time.time() + 90
    seen_stall = False
    while time.time() < deadline:
        screen = probe.pump(master, screen, 2)
        if 'не подавал признаков работы' in probe.plain(screen):
            seen_stall = True
            break
    detail = probe.replay_has(screen, 'checkpoint: finish the section in flight')
    seen_note = detail.get('framesWithPhrase', 0) > 0
    print('PASS: checkpoint ask visible' if seen_note else 'FAIL: checkpoint ask visible')
    if seen_note:
        print('row:', detail.get('firstRow', ''))
    if seen_stall:
        print('NOTE: verdict reported a silent fork instead of asking')

    children = []
    if os.path.isdir(sessions_dir):
        for path in glob.glob(os.path.join(sessions_dir, '*', 'session.v4.jsonl.zstd')):
            raw = subprocess.run(['zstd', '-dc', path], capture_output=True).stdout.decode('utf-8', 'replace')
            parent = None
            for line in raw.splitlines():
                try:
                    event = json.loads(line)
                except ValueError:
                    continue
                if event.get('type') == 'session':
                    parent = (event.get('data') or {}).get('parentSession')
                    break
            if parent:
                children.append((os.path.basename(os.path.dirname(path)), parent))
    print(('PASS: fork child session created  ' if children else 'FAIL: fork child session created  ') + repr(children))
finally:
    try:
        os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
    except OSError:
        pass
    proc.wait(timeout=10)
    os.close(master)
