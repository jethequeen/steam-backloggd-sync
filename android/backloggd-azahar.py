#!/usr/bin/env python3
"""Reports Azahar (3DS emulator) play time from an Android phone to steam-backloggd-sync.

Runs in Termux every 15 minutes (termux-job-scheduler). No Shizuku needed: Azahar keeps
its data in the user folder picked at setup, which is in shared storage, and Termux reads
it once storage access is granted (termux-setup-storage).

Azahar keeps one cumulative total per game in <user folder>/sysdata/play_time.bin
(log/play_time.bin before 2025-12), saved every 30 seconds while a game runs. The file is
a run of 16-byte entries, Title ID then seconds played, both little-endian uint64.

Each run compares those totals with the ones seen last time, credits the difference to
today and sends today's total per game to the site's /api/control endpoint, like the
Eden script. Games are named from 3dsdb (looked up once per new game).

Config: ~/.config/backloggd-azahar.env with SITE_URL and SYNC_TOKEN, and optionally
AZAHAR_DIR (Azahar's user folder) if the file is not found on its own.
The first run only records Azahar's totals: time played before the install is never sent.
  --scan         print Azahar's totals with game names and exit
  --test         check that the file and the site can both be reached
"""
import base64
import json
import os
import re
import shutil
import struct
import subprocess
import sys
import urllib.error
import urllib.request
from datetime import date, timedelta
from pathlib import Path

DB_URL = 'https://raw.githubusercontent.com/hax0kartik/3dsdb/master/jsons/list_{}.json'
DB_REGIONS = ('US', 'GB', 'JP')
HOME = Path.home()
ENV_FILE = HOME / '.config/backloggd-azahar.env'
STATE_FILE = HOME / '.local/state/backloggd-azahar.json'
STORAGE_ROOTS = ('/storage/emulated/0', '/sdcard')
KEEP_DAYS = 7
DEVICE = 'phone'
SYSTEM = '3ds'
NOTIFY_ID = 'backloggd-azahar'


def load_env():
    try:
        for line in ENV_FILE.read_text().splitlines():
            key, sep, value = line.partition('=')
            if sep and key.strip() and key.strip() not in os.environ:
                os.environ[key.strip()] = value.strip()
    except OSError:
        pass


def candidates_in(folder):
    folder = Path(folder)
    return [folder / 'sysdata/play_time.bin', folder / 'log/play_time.bin']


def find_playtime_file(state=None):
    """Path of Azahar's play_time.bin, or None. Looks in AZAHAR_DIR, then the last place it was
    found, then shared storage and SD cards (a few levels deep, Android/ skipped)."""
    places = []
    if os.environ.get('AZAHAR_DIR'):
        places += candidates_in(os.path.expanduser(os.environ['AZAHAR_DIR']))
    if state and state.get('file'):
        places.append(Path(state['file']))
    for p in places:
        if p.is_file():
            return p
    roots = list(STORAGE_ROOTS)
    try:
        roots += [str(p) for p in Path('/storage').iterdir() if p.name not in ('emulated', 'self')]
    except OSError:
        pass
    for root in roots:
        found = search(Path(root), 4)
        if found:
            return found
    return None


def search(folder, depth):
    # Newest layout first: a folder may hold both while Azahar moves the file.
    for p in candidates_in(folder):
        if p.is_file():
            return p
    if depth == 0:
        return None
    try:
        subdirs = sorted(p for p in folder.iterdir() if p.is_dir() and not p.name.startswith('.'))
    except OSError:
        return None
    for sub in subdirs:
        if sub.name == 'Android' and depth == 4:
            continue
        found = search(sub, depth - 1)
        if found:
            return found
    return None


def storage_readable():
    return any(os.access(r, os.R_OK) and _listable(r) for r in STORAGE_ROOTS)


def _listable(path):
    try:
        os.listdir(path)
        return True
    except OSError:
        return False


class AccessError(Exception):
    pass


ACCESS_HELP = ('Termux ne peut pas lire le fichier d’Azahar. Lance termux-setup-storage et autorise l’accès '
               'à tous les fichiers (Paramètres > Applis > Accès spécifiques des applis > Accès à tous les fichiers > Termux).')


def read_totals(path):
    """Azahar's totals as {title id: seconds}. Raises AccessError when Android refuses the read
    (Termux sees the file but lacks « all files » access: the file belongs to Azahar)."""
    try:
        return parse(Path(path).read_bytes())
    except PermissionError as err:
        # Shizuku, if set up for Eden, can still read it.
        data = read_with_rish(path)
        if data is None:
            raise AccessError(str(err)) from err
        return parse(data)


def read_with_rish(path):
    rish = os.environ.get('RISH') or shutil.which('rish')
    if not rish:
        return None
    try:
        out = subprocess.run([rish, '-c', f"echo RISH_OK; base64 '{path}'"], stdout=subprocess.PIPE,
                             stderr=subprocess.STDOUT, text=True, timeout=30).stdout
    except (OSError, subprocess.TimeoutExpired):
        return None
    if 'RISH_OK' not in out:
        return None
    lines = out.split('RISH_OK', 1)[1].split()
    try:
        return base64.b64decode(''.join(l for l in lines if re.fullmatch(r'[A-Za-z0-9+/=]+', l)))
    except ValueError:
        return None


def parse(data):
    totals = {}
    for i in range(0, len(data) - len(data) % 16, 16):
        title_id, seconds = struct.unpack('<QQ', data[i:i + 16])
        if title_id and seconds:
            totals[f'{title_id:016X}'] = seconds
    return totals


def notify(title, text):
    try:
        subprocess.run(['termux-notification', '--id', NOTIFY_ID, '--title', title, '--content', text], timeout=15)
    except (OSError, subprocess.TimeoutExpired):
        pass


def clear_notification():
    try:
        subprocess.run(['termux-notification-remove', NOTIFY_ID], timeout=15)
    except (OSError, subprocess.TimeoutExpired):
        pass


def clean_name(name):
    name = re.sub(r'[™®©]', '', name)
    return re.sub(r'\s+', ' ', name).strip()


def lookup_names(title_ids):
    """Names from 3dsdb for these Title IDs, US list first, then Europe, then Japan."""
    wanted, found = set(title_ids), {}
    for region in DB_REGIONS:
        if wanted <= set(found):
            break
        with urllib.request.urlopen(DB_URL.format(region), timeout=60) as res:
            entries = json.load(res)
        for entry in entries:
            tid = str(entry.get('TitleID', '')).upper()
            if tid in wanted and tid not in found and entry.get('Name'):
                found[tid] = clean_name(entry['Name'])
    return found


def load_state():
    try:
        return json.loads(STATE_FILE.read_text())
    except (OSError, ValueError):
        return None


def save_state(state):
    STATE_FILE.parent.mkdir(parents=True, exist_ok=True)
    tmp = STATE_FILE.with_suffix('.tmp')
    tmp.write_text(json.dumps(state, indent=1))
    tmp.replace(STATE_FILE)


def post(site, token, payload):
    req = urllib.request.Request(
        f'{site.rstrip("/")}/api/control',
        data=json.dumps(payload).encode(),
        method='POST',
        headers={'Authorization': f'Bearer {token}', 'Content-Type': 'application/json'},
    )
    with urllib.request.urlopen(req, timeout=20) as res:
        return 200 <= res.status < 300


def test_connection(site, token):
    try:
        post(site, token, {'action': 'ping', 'device': DEVICE})
        return 'OK : le site répond et accepte le token.'
    except urllib.error.HTTPError as err:
        if err.code == 401:
            return f'ÉCHEC : token refusé (401). Vérifie SYNC_TOKEN dans {ENV_FILE}.'
        if err.code == 404:
            return f'ÉCHEC : adresse introuvable (404). Vérifie SITE_URL dans {ENV_FILE}.'
        return f'ÉCHEC : le site a répondu {err.code}.'
    except Exception as err:
        return f'ÉCHEC : site injoignable ({err}).'


def credit(state, totals, today):
    """Moves the difference since last time onto today's totals."""
    for tid, seconds in totals.items():
        delta = seconds - state['known'].get(tid, 0)
        state['known'][tid] = seconds
        # A smaller total means Azahar's time was reset: start again from it.
        if delta <= 0:
            continue
        day = state['days'].setdefault(today, {})
        day[tid] = day.get(tid, 0) + delta / 60
        key = f'{today}|{tid}'
        if key not in state['dirty']:
            state['dirty'].append(key)


def flush(state, site, token):
    """Sends every pending day total; anything that fails stays pending for the next run."""
    unnamed = {k.split('|', 1)[1] for k in state['dirty']} - set(state['names'])
    if unnamed:
        try:
            state['names'].update(lookup_names(unnamed))
        except Exception as err:
            print(f'3dsdb lookup failed: {err}', file=sys.stderr)
            return
        for tid in unnamed - set(state['names']):
            # Not in 3dsdb: the page offers to pick the Backloggd entry by hand.
            state['names'][tid] = f'3DS {tid}'

    still_dirty = []
    for key in state['dirty']:
        day, tid = key.split('|', 1)
        minutes = state['days'].get(day, {}).get(tid)
        if minutes is None:
            continue
        payload = {'action': 'play', 'name': state['names'][tid], 'date': day, 'minutes': round(minutes, 1),
                   'system': SYSTEM, 'device': DEVICE}
        try:
            post(site, token, payload)
            print(f'{day} {state["names"][tid]} : {round(minutes)} min', flush=True)
        except Exception as err:
            print(f'send failed for {tid}: {err}', file=sys.stderr)
            still_dirty.append(key)
    state['dirty'] = still_dirty


def file_message():
    if not storage_readable():
        return 'ÉCHEC : Termux n’a pas accès au stockage. Lance termux-setup-storage et accepte.'
    return ('Azahar n’a pas encore de fichier de temps de jeu : joue 1 minute à un jeu, puis relance. '
            f'Sinon, mets AZAHAR_DIR=<dossier d’Azahar> dans {ENV_FILE}.')


def main():
    load_env()
    state = load_state()
    path = find_playtime_file(state)

    if '--scan' in sys.argv:
        if not path:
            sys.exit(file_message())
        print(path)
        try:
            totals = read_totals(path)
        except AccessError:
            sys.exit(f'ÉCHEC : {ACCESS_HELP}')
        names = (state or {}).get('names', {})
        missing = set(totals) - set(names)
        if missing:
            names.update(lookup_names(missing))
        for tid, seconds in sorted(totals.items(), key=lambda t: -t[1]):
            print(f'{tid}  {seconds // 3600} h {seconds % 3600 // 60:02d} min  {names.get(tid, "?")}')
        return

    site, token = os.environ.get('SITE_URL'), os.environ.get('SYNC_TOKEN')
    if not site or not token:
        sys.exit(f'SITE_URL et SYNC_TOKEN manquent dans {ENV_FILE}')
    if '://' not in site:
        site = f'https://{site}'

    if '--test' in sys.argv:
        if not path:
            print(file_message())
        else:
            try:
                read_totals(path)
                print(f'OK : Azahar lisible ({path}).')
            except AccessError:
                print(f'ÉCHEC : {ACCESS_HELP}')
        print(test_connection(site, token))
        return

    if not path:
        # No file yet: nothing to count. The first run that finds it takes the baseline.
        print(file_message(), file=sys.stderr)
        if state is None:
            sys.exit(1)
    try:
        totals = read_totals(path) if path else {}
    except AccessError as err:
        print(f'read failed: {err}', file=sys.stderr)
        notify('Backloggd : Azahar illisible', ACCESS_HELP)
        sys.exit(1)
    clear_notification()
    if state is None:
        # Counting starts now: the totals Azahar already holds are the baseline, never sent.
        state = {'known': dict(totals), 'days': {}, 'dirty': [], 'names': {}}
    if path:
        state['file'] = str(path)

    today = date.today().isoformat()
    credit(state, totals, today)
    cutoff = (date.today() - timedelta(days=KEEP_DAYS)).isoformat()
    state['days'] = {d: v for d, v in state['days'].items() if d >= cutoff}
    state['dirty'] = [k for k in state['dirty'] if k.split('|', 1)[0] >= cutoff]
    if state['dirty']:
        flush(state, site, token)
    else:
        # Nothing played: still tell the site this run happened, so the page shows the phone is alive.
        try:
            post(site, token, {'action': 'ping', 'device': DEVICE})
        except Exception as err:
            print(f'ping failed: {err}', file=sys.stderr)
    save_state(state)


if __name__ == '__main__':
    main()
