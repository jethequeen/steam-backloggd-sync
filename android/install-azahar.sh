#!/data/data/com.termux/files/usr/bin/bash
# Installs the Azahar (3DS) play-time reporter in Termux. Run with:
#   curl -sL https://raw.githubusercontent.com/jethequeen/steam-backloggd-sync/main/android/install-azahar.sh | bash
# Needs only Termux (no Shizuku): Azahar's folder is in shared storage. Re-run it to update.
set -euo pipefail
# Wrapped in a function so bash reads the whole script before running it: with `curl | bash`,
# a command reading stdin (pkg) would otherwise swallow the rest of the script.
main() {
REF="${REF:-main}"
RAW="https://raw.githubusercontent.com/jethequeen/steam-backloggd-sync/$REF/android"
BIN="$HOME/.local/bin"
ENV_FILE="$HOME/.config/backloggd-azahar.env"
STATE_FILE="$HOME/.local/state/backloggd-azahar.json"
OLD_ENV="$HOME/.config/backloggd-eden.env"

echo "Installation des paquets (python, termux-api)…"
pkg install -y python termux-api >/dev/null 2>&1 </dev/null || pkg install -y python termux-api </dev/null

# Shared storage access, asked once: Android shows a prompt to accept.
# Listing shared storage works without it, but reading another app's file needs it, so ask
# whenever Termux was never given storage access (no ~/storage folder yet).
if [ ! -d "$HOME/storage" ] || ! ls /storage/emulated/0 >/dev/null 2>&1; then
    echo "Accepte l'accès aux fichiers dans la fenêtre d'Android…"
    termux-setup-storage </dev/null || true
    for _ in $(seq 60); do [ -d "$HOME/storage" ] && break; sleep 2; done
fi

mkdir -p "$BIN" "$HOME/.config" "$HOME/.local/state"
curl -fsSL "$RAW/backloggd-azahar.py" -o "$BIN/backloggd-azahar.py"
chmod 755 "$BIN/backloggd-azahar.py"
# What the scheduled job runs; keeps the last runs in a small log.
cat > "$BIN/backloggd-azahar" <<SH
#!/data/data/com.termux/files/usr/bin/sh
log="\$HOME/.local/state/backloggd-azahar.log"
[ -f "\$log" ] && tail -n 200 "\$log" > "\$log.tmp" && mv "\$log.tmp" "\$log"
echo "--- \$(date '+%F %T')" >> "\$log"
export PATH="$PREFIX/bin:\$PATH"
exec "$PREFIX/bin/python" "$BIN/backloggd-azahar.py" "\$@" >> "\$log" 2>&1
SH
chmod 755 "$BIN/backloggd-azahar"

if [ ! -f "$ENV_FILE" ]; then
    umask 077
    if [ -f "$OLD_ENV" ]; then
        # Same site and token as the Eden script.
        grep -E '^(SITE_URL|SYNC_TOKEN)=' "$OLD_ENV" > "$ENV_FILE"
    else
        # Pasting into a phone terminal can bring invisible characters: keep printable ones only.
        read -rp "Colle le SYNC_TOKEN : " token < /dev/tty
        token="$(printf '%s' "$token" | tr -cd '[:graph:]')"
        printf 'SITE_URL=https://backloggd.netlify.app\nSYNC_TOKEN=%s\n' "$token" > "$ENV_FILE"
    fi
    umask 022
fi

# First run: records Azahar's current totals as the starting point (earlier time is not sent).
[ -f "$STATE_FILE" ] || python "$BIN/backloggd-azahar.py" 2>/dev/null || true

# Every 15 minutes (Android's shortest period), kept across reboots. 4242 is the Eden job.
termux-job-scheduler --job-id 4243 --period-ms 900000 --persisted true --script "$BIN/backloggd-azahar" >/dev/null

result="$(python "$BIN/backloggd-azahar.py" --test 2>&1 || true)"
echo "$result"
if printf '%s' "$result" | grep -q "Accès à tous les fichiers"; then
    # The file belongs to Azahar: Termux needs Android's « all files » access to read it.
    am start -a android.settings.MANAGE_APP_ALL_FILES_ACCESS_PERMISSION -d package:com.termux >/dev/null 2>&1 || true
    echo "PAS PRÊT : active l’accès à tous les fichiers pour Termux (écran ouvert), puis relance la même commande."
elif printf '%s' "$result" | grep -q "ÉCHEC"; then
    echo "PAS PRÊT : corrige le point ÉCHEC ci-dessus, puis relance la même commande."
else
    echo "Installé : vérification aux 15 minutes."
fi
}
main "$@"
