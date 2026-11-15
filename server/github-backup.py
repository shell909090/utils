#!/usr/bin/env python3
"""GitHub disaster backup using gh, git, git-lfs and 7z.

Includes Git/LFS, wiki, issues/comments/attachments, PR details/reviews and
release descriptions. Release uploads and arbitrary external links are excluded.

Existing JSON options: username, token, dest, ignores, onlyuser, zip.
GH_TOKEN may supply authentication instead of the optional token option.
Credentials are passed in the subprocess environment, never in clone URLs.
"""
import hashlib
import re
from urllib.parse import urlsplit
from urllib.request import urlopen
from urllib.error import HTTPError, URLError
import argparse
import datetime
import json
import logging
import os
import shutil
from pathlib import Path
import subprocess
import tempfile
import time

log = logging.getLogger(__name__)


def command(args, env, cwd=None):
    for attempt in range(3):
        result = subprocess.run(args, env=env, cwd=cwd, text=True,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        if not result.returncode:
            return result.stdout
        detail = result.stderr or ''
        transient = any(text in detail.lower() for text in (
            'http 502', 'http 503', 'http 504', 'connection reset',
            'unexpected eof', 'early eof', 'timed out', 'tls connection',
            'could not resolve host'))
        if transient and attempt < 2:
            log.warning('%s %s transient failure; retrying', args[0], args[1])
            time.sleep(2 ** attempt)
            continue
        for key in ('GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN'):
            if env.get(key):
                detail = detail.replace(env[key], '[REDACTED]')
        detail = re.sub(r'(https?://)[^\s/@]+:[^\s/@]+@', r'\1[REDACTED]@', detail)
        detail = re.sub(r'(https?://[^\s?]+)\?[^\s]*', r'\1?[REDACTED]', detail)
        raise RuntimeError(f'{args[0]} {args[1]} failed (exit {result.returncode}): {detail[-1200:].strip()}')


def environment(cfg):
    env = os.environ.copy()
    if cfg.get('token'):
        env['GH_TOKEN'] = cfg['token']
    if not env.get('GH_TOKEN') and not env.get('GITHUB_TOKEN'):
        raise ValueError('Supply token in config or GH_TOKEN in environment')
    # Suppress inherited debugging, which could expose authentication data.
    for key in list(env):
        if key in ('GH_DEBUG', 'DEBUG') or key.startswith('GIT_TRACE'):
            env.pop(key)
    env.pop('GIT_CURL_VERBOSE', None)
    env['GH_PROMPT_DISABLED'] = '1'
    env['GIT_TERMINAL_PROMPT'] = '0'
    # Process-local credential helper; no changes to ~/.gitconfig or credentials.
    settings = [('credential.helper', ''),
                ('credential.https://github.com.helper', '!gh auth git-credential')]
    count = int(env.get('GIT_CONFIG_COUNT', '0'))
    for index, (key, value) in enumerate(settings, count):
        env[f'GIT_CONFIG_KEY_{index}'] = key
        env[f'GIT_CONFIG_VALUE_{index}'] = value
    env['GIT_CONFIG_COUNT'] = str(count + len(settings))
    return env


def api_list(endpoint, env):
    # gh 2.46 supports pagination + jq, but not newer --slurp options.
    output = command(['gh', 'api', '--hostname', 'github.com', endpoint,
                      '--paginate', '--jq', '.[]'], env)
    # Decode a stream of JSON objects, including pretty-printed objects.
    decoder = json.JSONDecoder()
    items = []
    remaining = output.lstrip()
    while remaining:
        item, offset = decoder.raw_decode(remaining)
        items.append(item)
        remaining = remaining[offset:].lstrip()
    return items


def dump_json(filename, data):
    filename.parent.mkdir(parents=True, exist_ok=True)
    with filename.open('w') as stream:
        json.dump(data, stream)


def api_object(endpoint, env):
    return json.loads(command(['gh', 'api', '--hostname', 'github.com', endpoint], env))


def backup_attachments(records, dest, env):
    """Download only GitHub-hosted user attachments, deduplicated by content."""
    urls = set()
    for record in records:
        for url in re.findall(r'https://[^\s<>"\)]+', record.get('body') or ''):
            parsed = urlsplit(url)
            if parsed.username or parsed.password or parsed.port not in (None, 443):
                continue
            if ((parsed.hostname == 'github.com' and
                 (parsed.path.startswith('/user-attachments/') or '/files/' in parsed.path))
                or parsed.hostname in ('user-images.githubusercontent.com',
                                       'private-user-images.githubusercontent.com')):
                urls.add(url.rstrip('.,'))
    index = {}
    objects = dest / 'objects'
    for url in sorted(urls):
        objects.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryFile() as output:
            if urlsplit(url).hostname == 'user-images.githubusercontent.com':
                # Legacy public image CDN rejects token-authenticated requests.
                # Download anonymously; never attach API credentials here.
                try:
                    with urlopen(url, timeout=60) as response:
                        while block := response.read(1024 * 1024):
                            output.write(block)
                except HTTPError as error:
                    raise RuntimeError(f'Public attachment download failed: HTTP {error.code}; '
                                       f'url={url.split("?", 1)[0]}') from None
                except (URLError, TimeoutError):
                    raise RuntimeError('Public attachment download failed: network error') from None
                result = subprocess.CompletedProcess([], 0)
            else:
                result = download_authenticated_attachment(url, output, env)
            if result.returncode:
                # Do not print raw stderr or signed URL queries. Preserve only
                # HTTP status and an allowlisted transport error classification.
                detail = getattr(result, 'stderr', b'') or b''
                if isinstance(detail, bytes):
                    detail = detail.decode('utf-8', errors='replace')
                status = re.search(r'\bHTTP[ /]+(\d{3})\b', detail)
                reason = 'HTTP ' + status.group(1) if status else 'unknown transport error'
                if not status:
                    for marker in ('timeout', 'no such host', 'connection refused',
                                   'certificate', 'unexpected EOF'):
                        if marker.lower() in detail.lower():
                            reason = marker
                            break
                parsed = urlsplit(url)
                safe_url = parsed.scheme + '://' + parsed.hostname + parsed.path
                for value in (env.get('GH_TOKEN'), env.get('GITHUB_TOKEN')):
                    if value:
                        safe_url = safe_url.replace(value, '[REDACTED]')
                raise RuntimeError(f'GitHub attachment download failed: {reason}; '
                                   f'exit={result.returncode}; url={safe_url}')
            output.seek(0)
            digest = hashlib.sha256()
            while block := output.read(1024 * 1024):
                digest.update(block)
            name = digest.hexdigest()
            target = objects / name
            if not target.exists():
                output.seek(0)
                with target.open('wb') as stream:
                    while block := output.read(1024 * 1024):
                        stream.write(block)
            index[url] = 'objects/' + name
    dump_json(dest / 'index.json', index)


def download_authenticated_attachment(url, output, env):
    download_env = env.copy()
    if urlsplit(url).hostname == 'private-user-images.githubusercontent.com':
        download_env['GH_ENTERPRISE_TOKEN'] = env.get('GH_TOKEN') or env.get('GITHUB_TOKEN', '')
    return subprocess.run(['gh', 'api', '--hostname', 'github.com', url],
                          env=download_env, stdout=output, stderr=subprocess.PIPE)


def backup_metadata(full_name, name, dest, env):
    base = f'repos/{full_name}'
    issues = api_list(base + '/issues?state=all&per_page=100', env)
    comments = api_list(base + '/issues/comments?per_page=100', env)
    inline = api_list(base + '/pulls/comments?per_page=100', env)
    pulls = []
    reviews = []
    for item in api_list(base + '/pulls?state=all&per_page=100', env):
        number = item['number']
        pulls.append(api_object(base + f'/pulls/{number}', env))
        for review in api_list(base + f'/pulls/{number}/reviews?per_page=100', env):
            reviews.append(dict(review, pull_number=number))
    releases = api_list(base + '/releases?per_page=100', env)
    # Keep release descriptions and metadata, but no uploaded assets or binaries.
    for release in releases:
        release.pop('assets', None)
    for suffix, records in [('issues', issues), ('issue_comments', comments),
                            ('pulls', pulls), ('reviews', reviews),
                            ('review_comments', inline), ('releases', releases)]:
        dump_json(dest / (name + '_' + suffix + '.json'), records)
    backup_attachments(issues + comments + pulls + reviews + inline,
                       dest / (name + '_attachments'), env)


def backup_repos(cfg, dest, env):
    dest.mkdir(parents=True, exist_ok=True)
    repos = api_list('user/repos?type=all&per_page=100', env)
    if cfg.get('onlyuser', True):
        repos = [r for r in repos if r['owner']['login'].lower() == cfg['username'].lower()]
    dump_json(dest / (cfg['username'] + '_repos.json'), repos)
    ignores = set(cfg.get('ignores', []))
    for repo in repos:
        full_name = repo['full_name']
        if repo['name'] in ignores or full_name in ignores:
            continue
        # Preserve old names for own-repo backups; avoid cross-owner collisions.
        name = repo['name'] if cfg.get('onlyuser', True) else full_name
        repo_dir = dest / name
        repo_dir.parent.mkdir(parents=True, exist_ok=True)
        log.info('Backing up %s', full_name)
        backup_metadata(full_name, name, dest, env)
        url = 'https://github.com/' + full_name + '.git'
        if repo_dir.exists():
            # Replace legacy URLs, including any embedded credentials.
            command(['git', '-C', str(repo_dir), 'remote', 'set-url', 'origin', url], env)
            command(['git', '-C', str(repo_dir), 'fetch', '--prune', 'origin'], env)
        else:
            command(['gh', 'repo', 'clone', url, str(repo_dir), '--', '--mirror'], env)
        backup_wiki_lfs(repo, repo_dir, dest, name, env)


def backup_wiki_lfs(repo, repo_dir, dest, name, env):
    command(['git', '-C', str(repo_dir), 'lfs', 'fetch', '--all', 'origin'], env)
    if not repo.get('has_wiki'):
        return
    wiki_dir = dest / (name + '.wiki.git')
    url = 'https://github.com/' + repo['full_name'] + '.wiki.git'
    if wiki_dir.exists():
        command(['git', '-C', str(wiki_dir), 'remote', 'set-url', 'origin', url], env)
        command(['git', '-C', str(wiki_dir), 'fetch', '--prune', 'origin'], env)
    else:
        # Enabled wikis need not have any pages. GitHub deliberately conflates
        # absent and inaccessible private repositories; report that uncertainty.
        probe = subprocess.run(['git', 'ls-remote', url], env=env, text=True,
                               stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        if probe.returncode:
            if 'repository not found' in probe.stderr.lower():
                log.warning('Wiki absent or inaccessible: %s', repo['full_name'])
                dump_json(dest / (name + '_wiki_status.json'),
                          {'status': 'absent_or_inaccessible', 'url': url})
                return
            raise RuntimeError('Wiki availability check failed: ' + repo['full_name'])
        command(['git', 'clone', '--mirror', url, str(wiki_dir)], env)
    dump_json(dest / (name + '_wiki_status.json'), {'status': 'backed_up', 'url': url})


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--config', '-c', default='~/.config/github-backup/config.json')
    parser.add_argument('--loglevel', '-l')
    parser.add_argument('--prune', action='store_true',
                        help='after successful archive verification, apply retention in its directory')
    parser.add_argument('dest', nargs='?')
    args = parser.parse_args()
    with Path(args.config).expanduser().open() as stream:
        cfg = json.load(stream)
    logging.basicConfig(level=args.loglevel or cfg.get('loglevel', 'INFO'),
                        format='%(asctime)s [%(levelname)s] %(message)s')
    env = environment(cfg)
    for executable in ('gh', 'git', 'git-lfs') + (('7z',) if cfg.get('zip', True) else ()):
        if not shutil.which(executable):
            raise RuntimeError('Missing required executable: ' + executable)
    dest = Path(datetime.datetime.now().strftime(args.dest or cfg['dest'])).expanduser().absolute()
    if args.prune:
        if not cfg.get('zip', True) or not re.fullmatch(r'github-\d{8}-.+\.7z', dest.name):
            raise ValueError('--prune requires zip=true and filename github-YYYYMMDD-*.7z')
        snapshot_date = datetime.datetime.strptime(dest.name[7:15], '%Y%m%d').date()
        if snapshot_date != datetime.date.today():
            raise ValueError('--prune requires today in the snapshot filename')
        prune_script = Path(__file__).resolve().with_name('github-backup-prune.py')
        if not prune_script.is_file():
            raise ValueError('github-backup-prune.py must be installed beside this script')
    # New backups may contain private source/data, even though URLs lack tokens.
    os.umask(0o077)
    if cfg.get('zip', True):
        dest.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(prefix='github-backup-') as work:
            backup_repos(cfg, Path(work), env)
            # Fresh archive; never append to an old archive and retain stale repos.
            with tempfile.TemporaryDirectory(prefix='.github-backup-', dir=dest.parent) as staging:
                archive = Path(staging) / 'backup.7z'
                command(['7z', 'a', '-t7z', str(archive), '.'], env, cwd=work)
                command(['7z', 't', str(archive)], env)
                os.replace(archive, dest)
        if args.prune:
            output = command(['python3', str(prune_script), '--apply', str(dest.parent)], env)
            log.info('Retention: %s', output.strip())
    else:
        backup_repos(cfg, dest, env)


if __name__ == '__main__':
    try:
        main()
    except (RuntimeError, ValueError, OSError) as error:
        log.error('%s', error)
        raise SystemExit(1)
