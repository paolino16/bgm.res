import json
import os
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from src.rename import media_operation_lock as lock


class MediaOperationLockTests(unittest.TestCase):
    def test_live_process_detection_and_exception_release(self):
        self.assertTrue(lock._alive(os.getpid()))
        with tempfile.TemporaryDirectory() as tmp, patch.object(lock, 'DATA_PATH', Path(tmp)):
            with self.assertRaisesRegex(ValueError, 'fixture'):
                with lock.media_lock():
                    self.assertEqual(json.loads((Path(tmp) / '.media-write-lock' / 'owner.json').read_text())['pid'], os.getpid())
                    raise ValueError('fixture')
            self.assertFalse((Path(tmp) / '.media-write-lock').exists())

    def test_waits_for_live_owner_and_reclaims_dead_owner(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(lock, 'DATA_PATH', Path(tmp)):
            events = []
            def worker():
                with lock.media_lock():
                    events.append('second')
            with lock.media_lock():
                thread = threading.Thread(target=worker)
                thread.start()
                time.sleep(.12)
                self.assertEqual(events, [])
            thread.join(timeout=3)
            self.assertEqual(events, ['second'])
            folder = Path(tmp) / '.media-write-lock'
            folder.mkdir()
            (folder / 'owner.json').write_text(json.dumps({'pid': 99999999}))
            with lock.media_lock():
                self.assertTrue(folder.exists())
            self.assertFalse(folder.exists())


if __name__ == '__main__':
    unittest.main()
