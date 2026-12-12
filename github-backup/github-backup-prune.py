#!/usr/bin/env python3
"""Retain daily/weekly/monthly GitHub snapshots; dry-run unless --apply."""
import argparse
import datetime as dt
from pathlib import Path
import re
import stat

PATTERN = re.compile(r'^github-(\d{8})-.+\.7z$')


def retention_dates(today):
    dates = {today - dt.timedelta(days=i) for i in range(7)}
    monday = today - dt.timedelta(days=today.weekday())
    dates.update(monday - dt.timedelta(weeks=i) for i in range(5))
    month_index = today.year * 12 + today.month - 1
    for offset in range(12):
        year, month = divmod(month_index - offset, 12)
        dates.add(dt.date(year, month + 1, 1))
    return dates


def plan(directory, today):
    groups = {}
    for filename in directory.iterdir():
        match = PATTERN.fullmatch(filename.name)
        info = filename.lstat()
        if not match or not stat.S_ISREG(info.st_mode):
            continue
        try:
            date = dt.datetime.strptime(match[1], '%Y%m%d').date()
        except ValueError:
            continue
        if date > today:
            continue
        groups.setdefault(date, []).append((info.st_mtime_ns, filename.name, filename))
    keep, delete = [], []
    wanted = retention_dates(today)
    for date, files in sorted(groups.items()):
        files.sort(reverse=True)
        if date in wanted:
            keep.append(files.pop(0)[2])
        delete.extend(item[2] for item in files)
    return keep, delete


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('directory', type=Path)
    parser.add_argument('--today', type=dt.date.fromisoformat, default=dt.date.today())
    parser.add_argument('--apply', action='store_true')
    args = parser.parse_args()
    keep, delete = plan(args.directory, args.today)
    for item in keep:
        print('KEEP', item.name)
    for item in delete:
        print('DELETE' if args.apply else 'WOULD_DELETE', item.name)
        if args.apply:
            # Do not follow a link if a file was replaced since planning.
            if stat.S_ISREG(item.lstat().st_mode):
                item.unlink()
    print(f'keep={len(keep)} delete={len(delete)} mode={"apply" if args.apply else "dry-run"}')


if __name__ == '__main__':
    main()
