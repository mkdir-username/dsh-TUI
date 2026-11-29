#!/usr/bin/env python3
"""Live /compact on a seeded session under the real profile.

The fixture host never produced a fork child, and a brand-new session has nothing
to fork; this seeds the same synthetic history the fixture uses into a real
DSH_HOME session directory and resumes it in a pty. The caller parks
~/.dsh-tui state files for the duration.
"""
import glob
import importlib.util
import json
import os
import pty
import shutil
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
SEED_HOME = '/tmp/dsh-real-seed-home'
SID = '66666666-6666-4666-8666-666666666666'
KEY = '--' + os.path.realpath('/tmp/rp-live-real').strip('/').replace('/', '-') + '--'
BOOT = os.environ.get('DSH_PROBE_BOOT') or os.path.expanduser('~/.dsh/runtime/current/boot.mjs')

# The host keys the session directory by the cwd realpath and rejects a header
# whose cwd names the literal path: seed and copy under the realpath key.
WS_REAL = os.path.realpath(WS)
probe.seed(SEED_HOME, WS_REAL, SID)
sources = glob.glob(os.path.join(SEED_HOME, 'sessions', '*', SID))
source = sources[0] if sources else os.path.join(SEED_HOME, 'sessions', KEY, SID)
target_dir = os.path.join(HOME, '.dsh', 'sessions', KEY)
os.makedirs(target_dir, exist_ok=True)
target = os.path.join(target_dir, SID)
if os.path.isdir(target):
    # A stale sibling inside the session store breaks the workspace scan, so the
    # previous synthetic copy is quarantined outside it.
    os.makedirs('/tmp/rp-seed-quarantine', exist_ok=True)
    shutil.move(target, f'/tmp/rp-seed-quarantine/{SID}.prev-{int(time.time())}')
shutil.copytree(source, target, dirs_exist_ok=True)
print('seeded session', SID[:8])

env = {**os.environ, 'TERM': 'xterm-256color',
       'DSH_TUI_RP_CHECKPOINT_MS': '6000', 'DSH_TUI_RP_HANG_MS': '120000'}
# The real launcher (`ds`) exports the provider route; without it the fork child
# dies on `no credential for provider route "ollama"` before its first token.
env.update(probe.provider_env())
env.setdefault('OLLAMA_GUARD_BASE_URL', 'http://127.0.0.1:9478/v1')
env.setdefault('OLLAMA_GUARD_TOKEN', 'ollama-guard')
env.setdefault('DSH_LLM_ROUTE', 'opencode')
subprocess.run(['/Users/username/.claude/bin/ollama-guard-ensure'], capture_output=True, check=False)
master, slave = pty.openpty()
size_pty(slave)
proc = subprocess.Popen(['node', BOOT, '--resume', SID], cwd=WS, env=env,
                        stdin=slave, stdout=slave, stderr=slave, preexec_fn=os.setsid)
os.close(slave)

screen = ''
try:
    ready, screen = probe.wait_for(master, screen, '❯', 60)
    print('PASS: composer' if ready else 'FAIL: composer')
    if not ready:
        print(probe.plain(screen)[-2000:])
        raise SystemExit(1)
    os.write(master, b'/compact\n')
    stage, screen = probe.wait_for(master, screen, 'restruct-plan', 30)
    print('PASS: restruct-plan stage' if stage else 'FAIL: restruct-plan stage')

    # The ask is due on the cycle's first tick (<=30 s). A diffing renderer
    # writes only changed cells, so a regex over the raw bytes misses text that
    # is split across writes: replay the capture into a terminal and assert on
    # the visible screen instead.
    deadline = time.time() + 90
    seen_stall = False
    while time.time() < deadline:
        screen = probe.pump(master, screen, 2)
        if 'не подавал признаков работы' in probe.plain(screen):
            seen_stall = True
            break
    raw_path = '/tmp/rp-raw-stream.txt'
    with open(raw_path, 'w') as handle:
        handle.write(screen)
    replay = subprocess.run(
        ['node', os.path.join(FORK, 'scripts', 'lib', 'screen-replay.mjs'), raw_path, '120', '40',
         'checkpoint: finish the section in flight'],
        capture_output=True, text=True)
    try:
        detail = json.loads(replay.stdout)
    except ValueError:
        detail = {'framesWithPhrase': 0, 'firstRow': ''}
    seen_note = detail.get('framesWithPhrase', 0) > 0
    print('PASS: checkpoint ask visible' if seen_note else 'FAIL: checkpoint ask visible')
    if seen_note:
        print('row:', detail.get('firstRow'))
    print('--- screen tail ---')
    print(probe.plain(screen)[-1200:])
    print('--- end screen ---')
    if seen_stall:
        print('NOTE: the verdict reported a silent fork instead of asking')

    children = []
    for path in glob.glob(os.path.join(target_dir, '*', 'session.v4.jsonl.zstd')):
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
