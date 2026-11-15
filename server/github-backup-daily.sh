#!/bin/sh
# Called by a user's crontab. No token is read or printed here.
set -eu
umask 077
PATH=/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin
export PATH
state="$HOME/.local/state/github-backup"
scripts=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
config=${GITHUB_BACKUP_CONFIG:-"$HOME/.config/github-backup/config.json"}
mkdir -p "$state"
exec 9>"$state/run.lock"
flock -n 9 || exit 0
# Rotate before opening this run's log, including logs from failed runs.
if output=$(/usr/sbin/logrotate --state "$state/logrotate.status" \
    "$HOME/.config/github-backup/logrotate.conf" 2>&1); then
    [ -z "$output" ] || printf '%s\n' "$output" >>"$state/run.log"
else
    printf 'logrotate failed: %s\n' "$output" >>"$state/run.log"
    exit 1
fi
# Backup resolves dest once and prunes that exact directory after validation.
python3 "$scripts/github-backup.py" --config "$config" --prune >>"$state/run.log" 2>&1
