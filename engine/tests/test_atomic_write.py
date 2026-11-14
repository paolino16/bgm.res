import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from src.rename.task_schema import atomic_write


class AtomicWriteTests(unittest.TestCase):
    def test_transient_windows_lock_retries_atomic_rename_without_touching_old_bytes(self):
        with tempfile.TemporaryDirectory() as folder:
            target = Path(folder) / 'journal.json'
            target.write_text('{"old": true}', encoding='utf-8')
            original = Path.replace
            calls = []
            def replace(temp, destination):
                calls.append(temp)
                if len(calls) < 3:
                    self.assertEqual(target.read_text(), '{"old": true}')
                    error = PermissionError('sharing lock')
                    error.winerror = 32
                    raise error
                return original(temp, destination)
            with patch.object(Path, 'replace', replace), patch('src.rename.task_schema.time.sleep'):
                atomic_write(target, {'new': True})
            self.assertEqual(len(calls), 3)
            self.assertEqual(len(set(calls)), 1)
            self.assertEqual(json.loads(target.read_text()), {'new': True})
            self.assertEqual(list(Path(folder).glob('*.tmp')), [])

    def test_persistent_denial_is_reported_and_preserves_previous_file(self):
        with tempfile.TemporaryDirectory() as folder:
            target = Path(folder) / 'journal.json'
            target.write_text('{"old": true}', encoding='utf-8')
            error = PermissionError('denied')
            error.winerror = 5
            with patch.object(Path, 'replace', side_effect=error) as replace, patch('src.rename.task_schema.time.sleep'):
                with self.assertRaises(PermissionError):
                    atomic_write(target, {'new': True})
                self.assertEqual(replace.call_count, 7)
            self.assertEqual(target.read_text(), '{"old": true}')
            self.assertEqual(list(Path(folder).glob('*.tmp')), [])

    def test_non_windows_permission_error_is_not_retried(self):
        with tempfile.TemporaryDirectory() as folder:
            target = Path(folder) / 'journal.json'
            with patch.object(Path, 'replace', side_effect=PermissionError('permanent')) as replace:
                with self.assertRaises(PermissionError):
                    atomic_write(target, {})
                self.assertEqual(replace.call_count, 1)
