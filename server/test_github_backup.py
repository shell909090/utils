"""Offline tests: no real config, credentials, GitHub, or git repositories."""
import importlib.util
import io
import json
import os
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('backup', Path(__file__).with_name('github-backup.py'))
b = importlib.util.module_from_spec(spec)
spec.loader.exec_module(b)


class BackupTests(unittest.TestCase):
    def test_prune_uses_successful_archive_directory(self):
        with tempfile.TemporaryDirectory() as directory:
            dest = Path(directory) / 'custom output' / ('github-' + b.datetime.date.today().strftime('%Y%m%d') + '-test.7z')
            config = Path(directory) / 'fake.json'
            config.write_text(json.dumps({'username': 'fake', 'token': 'FAKE', 'dest': str(dest)}))
            calls = []
            def run(args, env, cwd=None):
                calls.append(args)
                if args[:2] == ['7z', 'a']:
                    Path(args[3]).write_bytes(b'archive')
                if args[0] == 'python3':
                    self.assertTrue(dest.is_file())
                    self.assertEqual(args[-1], str(dest.parent))
                return ''
            with patch('sys.argv', ['test', '-c', str(config), '--prune']), patch.object(b.shutil, 'which', return_value='/fake/tool'), patch.object(b, 'backup_repos'), patch.object(b, 'command', side_effect=run):
                b.main()
            self.assertEqual(calls[-1][0], 'python3')
            self.assertEqual(calls[-2][:2], ['7z', 't'])

    def test_prune_rejects_non_snapshot_destination_before_backup(self):
        with tempfile.TemporaryDirectory() as directory:
            config = Path(directory) / 'fake.json'
            config.write_text(json.dumps({'token': 'FAKE', 'dest': str(Path(directory)/'backup.7z')}))
            with patch('sys.argv', ['test', '-c', str(config), '--prune']), patch.object(b.shutil, 'which', return_value='/fake/tool'), patch.object(b, 'backup_repos') as backup:
                with self.assertRaises(ValueError):
                    b.main()
                backup.assert_not_called()

    def test_paginated_json_stream(self):
        with patch.object(b, 'command', return_value=' {"number":1}\n{\n"number":2\n}\n') as run:
            self.assertEqual(b.api_list('repos/a/b/issues', {}), [{'number': 1}, {'number': 2}])
            self.assertIn('--paginate', run.call_args.args[0])

    def test_metadata_relationships_and_no_release_assets(self):
        def listing(endpoint, env):
            if '/pulls?' in endpoint:
                return [{'number': 7}]
            if '/reviews?' in endpoint:
                return [{'body': 'review', 'id': 9}]
            if '/releases?' in endpoint:
                return [{'body': 'notes', 'assets': [{'name': 'binary'}]}]
            return [{'body': 'discussion'}]
        with tempfile.TemporaryDirectory() as directory, patch.object(b, 'api_list', side_effect=listing), patch.object(b, 'api_object', return_value={'number': 7, 'body': 'detail'}), patch.object(b, 'backup_attachments') as attachments:
            dest = Path(directory)
            b.backup_metadata('a/b', 'b', dest, {})
            releases = json.loads((dest / 'b_releases.json').read_text())
            self.assertEqual(releases, [{'body': 'notes'}])
            reviews = json.loads((dest / 'b_reviews.json').read_text())
            self.assertEqual(reviews[0]['pull_number'], 7)
            bodies = [r['body'] for r in attachments.call_args.args[0]]
            self.assertIn('review', bodies)
            self.assertNotIn('notes', bodies)

    def test_attachments_dedup_and_failure(self):
        body = ('https://github.com/user-attachments/assets/a '
                'https://user-images.githubusercontent.com/b.png '
                'https://evil.invalid/a '
                'https://github.com/a/b/releases/download/v/file')
        def download(args, **kw):
            kw['stdout'].write(b'same attachment')
            return SimpleNamespace(returncode=0)
        with tempfile.TemporaryDirectory() as directory, patch.object(b.subprocess, 'run', side_effect=download) as run, patch.object(b, 'urlopen', return_value=io.BytesIO(b'same attachment')) as public:
            dest = Path(directory)
            b.backup_attachments([{'body': body}], dest, {})
            self.assertEqual(run.call_count, 1)
            self.assertEqual(public.call_args.args, ('https://user-images.githubusercontent.com/b.png',))
            self.assertEqual(len(list((dest / 'objects').iterdir())), 1)
            self.assertEqual(len(json.loads((dest / 'index.json').read_text())), 2)
        with tempfile.TemporaryDirectory() as directory, patch.object(b.subprocess, 'run', return_value=SimpleNamespace(returncode=1)):
            with self.assertRaises(RuntimeError):
                b.backup_attachments([{'body': body}], Path(directory), {})

    def test_lfs_and_missing_wiki(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(b, 'command') as command, patch.object(b.subprocess, 'run', return_value=SimpleNamespace(returncode=128, stderr='Repository not found')):
            dest = Path(directory)
            b.backup_wiki_lfs({'full_name': 'a/b', 'has_wiki': True}, dest/'b', dest, 'b', {})
            self.assertIn('lfs', command.call_args_list[0].args[0])
            self.assertIn('--all', command.call_args_list[0].args[0])
            self.assertEqual(json.loads((dest/'b_wiki_status.json').read_text())['status'], 'absent_or_inaccessible')

    def test_attachment_error_has_status_without_secrets(self):
        url = 'https://github.com/user-attachments/assets/example?jwt=SIGNED_SECRET'
        result = SimpleNamespace(returncode=1, stderr=b'gh: Not Found (HTTP 404) FAKE_SECRET SIGNED_SECRET')
        with tempfile.TemporaryDirectory() as directory, patch.object(b.subprocess, 'run', return_value=result):
            with self.assertRaises(RuntimeError) as error:
                b.backup_attachments([{'body': url}], Path(directory), {'GH_TOKEN': 'FAKE_SECRET'})
            message = str(error.exception)
            self.assertIn('HTTP 404', message)
            self.assertIn('/assets/example', message)
            self.assertNotIn('FAKE_SECRET', message)
            self.assertNotIn('SIGNED_SECRET', message)
            self.assertNotIn('?jwt', message)

    def test_environment_and_error_redaction(self):
        with patch.dict(os.environ, {'GH_DEBUG': 'api', 'GIT_TRACE': '1'}, clear=True):
            env = b.environment({'token': 'FAKE_SECRET'})
        self.assertEqual(env['GH_TOKEN'], 'FAKE_SECRET')
        self.assertNotIn('GH_DEBUG', env)
        self.assertNotIn('GIT_TRACE', env)
        with patch.object(b.subprocess, 'run', return_value=SimpleNamespace(returncode=1, stderr='FAKE_SECRET')) as run:
            with self.assertRaises(RuntimeError) as error:
                b.command(['gh', 'api', 'user/repos'], env)
            self.assertNotIn('FAKE_SECRET', str(error.exception))
            self.assertNotIn('FAKE_SECRET', ' '.join(run.call_args.args[0]))

    def test_transient_retry_then_success(self):
        results = [SimpleNamespace(returncode=1, stderr='HTTP 503'),
                   SimpleNamespace(returncode=0, stdout='ok')]
        with patch.object(b.subprocess, 'run', side_effect=results) as run, patch.object(b.time, 'sleep') as sleep:
            self.assertEqual(b.command(['gh', 'api', 'user/repos'], {}), 'ok')
            self.assertEqual(run.call_count, 2)
            sleep.assert_called_once_with(1)

    def test_permanent_failure_no_retry_and_redaction(self):
        detail = ('HTTP 403 token=FAKE_SECRET '
                  'https://username:password@github.com/a/b '
                  'https://github.com/a?jwt=SIGNED_SECRET')
        with patch.object(b.subprocess, 'run', return_value=SimpleNamespace(returncode=1, stderr=detail)) as run, patch.object(b.time, 'sleep') as sleep:
            with self.assertRaises(RuntimeError) as error:
                b.command(['gh', 'api', 'user/repos'], {'GH_TOKEN': 'FAKE_SECRET'})
            self.assertEqual(run.call_count, 1)
            sleep.assert_not_called()
            message = str(error.exception)
            self.assertIn('HTTP 403', message)
            for secret in ('FAKE_SECRET', 'SIGNED_SECRET', 'username', 'password'):
                self.assertNotIn(secret, message)

    def test_transient_retry_is_bounded(self):
        with patch.object(b.subprocess, 'run', return_value=SimpleNamespace(returncode=1, stderr='connection reset')) as run, patch.object(b.time, 'sleep') as sleep:
            with self.assertRaises(RuntimeError):
                b.command(['gh', 'api', 'user/repos'], {})
            self.assertEqual(run.call_count, 3)
            self.assertEqual(sleep.call_count, 2)

    def test_missing_dependency_before_api(self):
        with tempfile.TemporaryDirectory() as directory:
            config = Path(directory)/'fake.json'
            config.write_text(json.dumps({'username': 'test', 'token': 'FAKE', 'dest': str(Path(directory)/'backup.7z')}))
            with patch('sys.argv', ['test', '-c', str(config)]), patch.object(b.shutil, 'which', side_effect=lambda name: None if name == '7z' else '/fake/tool'), patch.object(b, 'backup_repos') as backup, patch.object(b, 'api_list') as api:
                with self.assertRaisesRegex(RuntimeError, 'Missing required executable: 7z'):
                    b.main()
                backup.assert_not_called()
                api.assert_not_called()

    def test_failed_archive_preserves_previous_backup(self):
        with tempfile.TemporaryDirectory() as directory:
            dest = Path(directory)/'backup.7z'
            dest.write_bytes(b'previous good archive')
            config = Path(directory)/'fake.json'
            config.write_text(json.dumps({'username': 'test', 'token': 'FAKE', 'dest': str(dest)}))
            def fail_archive(args, env, cwd=None):
                if args[1] == 'a':
                    Path(args[3]).write_bytes(b'new corrupt archive')
                    return ''
                raise RuntimeError('verification failed')
            with patch('sys.argv', ['test', '-c', str(config)]), patch.object(b.shutil, 'which', return_value='/fake/tool'), patch.object(b, 'backup_repos'), patch.object(b, 'command', side_effect=fail_archive):
                with self.assertRaises(RuntimeError):
                    b.main()
            self.assertEqual(dest.read_bytes(), b'previous good archive')


if __name__ == '__main__':
    unittest.main()
