#!/bin/bash

set -eo pipefail

TGT="${1:?missing SSH target}"
if [[ "$TGT" == *.tar.gz.gpg ]]; then
    TGT=${TGT::-11}
fi
workdir=$(mktemp -d /tmp/backup.XXXXXXXXXX)
ssh_options=(-o ControlMaster=auto -o "ControlPath=$workdir/socket" -o ControlPersist=1m)
output="$TGT.tar.gz.gpg"
partial=
cleanup_local() {
    if [[ -n "$partial" && -f "$partial" ]]; then
        rm -- "$partial"
    fi
    if [[ -S "$workdir/socket" ]]; then
        ssh "${ssh_options[@]}" -O exit "$TGT" || true
    fi
    rmdir -- "$workdir"
}
trap cleanup_local EXIT

echo "create backup."
remote_dir=$(ssh -T "${ssh_options[@]}" "$TGT" 'set -e; dir=$(mktemp -d); cd "$dir"; pwd -P')
# Quote the remote path for the login shell that SSH uses to run each command.
quoted_dir="'${remote_dir//\'/\'\\\'\'}'"
ssh -t "${ssh_options[@]}" "$TGT" "set -e; cd $quoted_dir;" '
    archive_dir=$PWD
    tmpdir=$archive_dir/work
    cleanup() {
        rm -r -- "$tmpdir"
        if [ ! -f "$archive_dir/backup.tar.gz" ]; then
            rm -r -- "$archive_dir"
        fi
    }
    trap cleanup EXIT
    mkdir -- "$tmpdir"
    cd "$tmpdir"
    apt-mark showmanual > apt-mark-manual.lst
    dpkg -l > dpkg.lst
    tar uf backup.tar apt-mark-manual.lst dpkg.lst ~/service ~/configs
    sudo /bin/sh -e -s -- "$HOME/configs" <<"CONFIG_LOOP"
while read entry || [ -n "$entry" ]; do
    # Each line supplies tar arguments with shell word splitting and globbing.
    tar uf backup.tar $entry
done < "$1"
CONFIG_LOOP
    if [ -x ~/backup.sh ]; then
        tar uf backup.tar ~/backup.sh
        ~/backup.sh
    fi
    gzip -c backup.tar > "$archive_dir/backup.partial"
    mv "$archive_dir/backup.partial" "$archive_dir/backup.tar.gz"
' || exit 1

archive="$remote_dir/backup.tar.gz"
echo "copy backup from $TGT:$archive"
partial=$(mktemp -- "$output.XXXXXXXXXX")
ssh -T "${ssh_options[@]}" "$TGT" "cat $quoted_dir/backup.tar.gz" |
    gpg -e -r 0xC9A514BA45DE0475! > "$partial"
mv -fT -- "$partial" "$output"
partial=

echo "cleanup remote"
ssh -T "${ssh_options[@]}" "$TGT" "rm -- $quoted_dir/backup.tar.gz && rmdir -- $quoted_dir"
