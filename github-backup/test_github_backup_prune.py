import datetime as dt
import importlib.util
import os
from pathlib import Path
import tempfile
import unittest

spec = importlib.util.spec_from_file_location('prune', Path(__file__).with_name('github-backup-prune.py'))
p = importlib.util.module_from_spec(spec)
spec.loader.exec_module(p)


class RetentionTests(unittest.TestCase):
    def test_windows_sunday(self):
        dates = p.retention_dates(dt.date(2026, 11, 15))
        for day in range(9, 16):
            self.assertIn(dt.date(2026, 11, day), dates)
        self.assertIn(dt.date(2026, 10, 12), dates)
        self.assertNotIn(dt.date(2026, 10, 5), dates)
        self.assertIn(dt.date(2025, 12, 1), dates)
        self.assertNotIn(dt.date(2025, 11, 1), dates)
        self.assertNotIn(dt.date(2026, 11, 8), dates)

    def test_monday_year_leap(self):
        dates = p.retention_dates(dt.date(2024, 3, 4))
        self.assertIn(dt.date(2024, 2, 29), dates)
        self.assertIn(dt.date(2024, 2, 5), dates)
        self.assertNotIn(dt.date(2024, 1, 29), dates)
        self.assertIn(dt.date(2023, 4, 1), dates)
        january = p.retention_dates(dt.date(2026, 1, 1))
        self.assertIn(dt.date(2025, 12, 31), january)
        self.assertIn(dt.date(2025, 2, 1), january)

    def test_files_and_duplicates(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            names = ['github-20261115-a.7z', 'github-20261115-b.7z',
                     'github-20261108-a.7z', 'github-20261116-a.7z',
                     'github-20260230-a.7z', 'unrelated.7z']
            for name in names:
                (root/name).write_text('test')
                os.utime(root/name, ns=(1, 1))
            (root/'github-20261101-dir.7z').mkdir()
            (root/'github-20261101-link.7z').symlink_to(root/'unrelated.7z')
            keep, delete = p.plan(root, dt.date(2026, 11, 15))
            self.assertEqual([f.name for f in keep], ['github-20261115-b.7z'])
            self.assertEqual({f.name for f in delete}, {'github-20261115-a.7z', 'github-20261108-a.7z'})
            self.assertTrue(all((root/n).exists() for n in names))
            os.utime(root/'github-20261115-a.7z', ns=(2, 2))
            self.assertEqual(p.plan(root, dt.date(2026, 11, 15))[0][0].name, 'github-20261115-a.7z')


if __name__ == '__main__':
    unittest.main()
