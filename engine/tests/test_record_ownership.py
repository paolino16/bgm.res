import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from src.rename import trans, ownership_transfer
from src.rename.record_ownership import OwnershipIndex, key
from src.rename.task_schema import atomic_write


class OwnershipTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.records = self.root / 'record'
        self.records.mkdir()
        self.enterContext(patch.object(trans, 'RECORD_PATH', self.records))
        self.enterContext(patch.object(trans.cm, 'get_config', return_value='复制'))
        self.enterContext(patch.object(trans, 'logger'))
        self.source = self.root / 'source.mkv'
        self.source.write_bytes(b'original')
        self.old = self.root / 'old.mkv'
        self.old.write_bytes(b'old output')
        self.new = self.root / 'new.mkv'
        self.record('old', {str(self.source): {'target': str(self.old)}})

    def record(self, uid, entries, **extra):
        atomic_write(self.records / f'{uid}.json', {'status': 'completed', 'entries': entries, **extra})

    def read(self, uid):
        return json.loads((self.records / f'{uid}.json').read_text(encoding='utf-8'))

    def run_mapping(self, mapping=None, mode='复制', uid='new'):
        worker = trans.Trans(mapping or {self.source: self.new}, uid, save_plan=False, resolve_versions=False)
        worker.mode = mode
        return worker.trans_file()

    def test_new_source_mapping_removes_old_output_and_record_claim(self):
        other = self.root / 'unrelated.mkv'
        self.record('old', {str(self.source): {'target': str(self.old)}, str(other): {'target': 'untouched'}},
                    episode_bindings=[{'source': str(self.source)}, {'source': str(other)}])
        self.assertIsNone(self.run_mapping())
        self.assertEqual(self.new.read_bytes(), b'original')
        self.assertFalse(self.old.exists())
        self.assertEqual(self.read('old')['entries'], {str(other): {'target': 'untouched'}})
        self.assertEqual(self.read('old')['episode_bindings'], [{'source': str(other)}])
        self.assertEqual(self.read('new')['replaced_tasks'], ['old'])
        with OwnershipIndex(self.records).open() as index:
            self.assertEqual(index.matches([self.source]), {('new', key(self.source))})
        self.assertFalse(list(self.root.glob('.bgm-replace-*.tmp')))

    def test_active_ani_source_cannot_be_taken_over(self):
        self.record('old', {str(self.source): {'target': str(self.old), 'aniRssVideo': True}},
                    source='ani-rss', trackingStatus='active')
        result = self.run_mapping()
        self.assertIn('请先结束追番', result)
        self.assertFalse(self.new.exists())
        self.assertTrue(self.old.exists())

    def test_reused_symlink_is_rebuilt_when_its_old_mirror_is_retired(self):
        mirror = self.root / 'old-mirror.mkv'
        mirror.hardlink_to(self.source)
        self.old.unlink()
        try:
            self.old.symlink_to(mirror)
        except OSError:
            self.skipTest('File symlinks unavailable')
        self.record('old', {str(self.source): {'target': str(self.old), 'mirror': str(mirror)}})
        self.assertIsNone(self.run_mapping({self.source: self.old}, mode='链接'))
        self.assertEqual(self.old.read_bytes(), b'original')
        self.assertFalse(mirror.exists())
        self.assertEqual(self.read('old')['entries'], {})

    def test_same_output_is_overwritten_by_new_source(self):
        second = self.root / 'second.mkv'
        second.write_bytes(b'new content')
        self.assertIsNone(self.run_mapping({second: self.old}))
        self.assertEqual(self.old.read_bytes(), b'new content')
        self.assertEqual(self.read('old')['entries'], {})
        self.assertEqual(self.source.read_bytes(), b'original')

    def test_file_creation_failure_restores_old_output_and_records(self):
        original = (self.records / 'old.json').read_bytes()
        with patch.object(trans.shutil, 'copy', side_effect=OSError('disk full')):
            result = self.run_mapping()
        self.assertIn('旧记录和旧输出已保留', result)
        self.assertEqual(self.old.read_bytes(), b'old output')
        self.assertEqual((self.records / 'old.json').read_bytes(), original)
        self.assertFalse(self.new.exists())
        self.assertFalse((self.records / 'new.json').exists())

    def test_metadata_commit_failure_rolls_back_both_tasks_and_files(self):
        original = (self.records / 'old.json').read_bytes()
        with patch.object(ownership_transfer, 'atomic_write', side_effect=OSError('record locked')):
            result = self.run_mapping()
        self.assertIn('record locked', result)
        self.assertEqual(self.old.read_bytes(), b'old output')
        self.assertEqual((self.records / 'old.json').read_bytes(), original)
        self.assertFalse(self.new.exists())
        self.assertFalse((self.records / 'new.json').exists())

    def test_failed_same_task_replacement_restores_own_record(self):
        original = (self.records / 'old.json').read_bytes()
        with patch.object(trans.shutil, 'copy', side_effect=OSError('disk full')):
            self.assertIsInstance(self.run_mapping(uid='old'), str)
        self.assertEqual((self.records / 'old.json').read_bytes(), original)
        self.assertEqual(self.old.read_bytes(), b'old output')

    def test_failed_cut_restores_sources_already_moved(self):
        second = self.root / 'second.mkv'
        second.write_bytes(b'second')
        destination = self.root / 'second-new.mkv'
        move = trans.shutil.move
        def fail_second(source, target):
            if source == second:
                raise OSError('move failed')
            return move(source, target)
        with patch.object(trans.shutil, 'move', side_effect=fail_second):
            result = self.run_mapping({self.source: self.new, second: destination}, mode='剪切')
        self.assertIsInstance(result, str)
        self.assertEqual(self.source.read_bytes(), b'original')
        self.assertEqual(second.read_bytes(), b'second')
        self.assertTrue(self.old.exists())
        self.assertFalse(self.new.exists())

    def test_legacy_overlap_chain_is_transferred_without_dangling_owners(self):
        other = self.root / 'other-source.mkv'
        third = self.root / 'third.mkv'
        third.write_bytes(b'third')
        self.record('second', {str(other): {'target': str(self.old)}})
        self.record('third', {str(other): {'target': str(third)}})
        self.assertIsNone(self.run_mapping())
        for uid in ('old', 'second', 'third'):
            self.assertEqual(self.read(uid)['entries'], {})
        self.assertFalse(third.exists())
        self.assertEqual(self.read('new')['replaced_tasks'], ['old', 'second', 'third'])

    def test_unregistered_target_and_registered_original_are_not_overwritten(self):
        existing = self.root / 'unregistered.mkv'
        existing.write_bytes(b'keep')
        self.assertIsInstance(self.run_mapping({self.source: existing}), str)
        self.assertEqual(existing.read_bytes(), b'keep')
        self.assertIsInstance(self.run_mapping({existing: self.source}), str)
        self.assertEqual(self.source.read_bytes(), b'original')

    def test_index_reuses_unchanged_records_and_notices_external_changes_and_removal(self):
        index = OwnershipIndex(self.records)
        with index.open() as ownership:
            self.assertTrue(ownership.matches([self.old]))
        read = Path.read_text
        reads = []
        def tracking(path, *args, **kwargs):
            reads.append(path.name)
            return read(path, *args, **kwargs)
        with patch.object(Path, 'read_text', tracking):
            with index.open() as ownership:
                self.assertTrue(ownership.matches([self.source]))
            self.assertEqual(reads, [])
            self.record('old', {str(self.source): {'target': str(self.new)}})
            with index.open() as ownership:
                self.assertFalse(ownership.matches([self.old]))
                self.assertTrue(ownership.matches([self.new]))
            self.assertEqual(reads, ['old.json'])
        (self.records / 'old.json').unlink()
        with index.open() as ownership:
            self.assertFalse(ownership.matches([self.source, self.new]))

    def test_building_index_does_not_modify_legacy_records(self):
        self.record('duplicate', {str(self.source): {'target': str(self.old)}})
        before = {p: p.read_bytes() for p in self.records.glob('*.json')}
        with OwnershipIndex(self.records).open() as ownership:
            self.assertEqual(len(ownership.matches([self.source])), 2)
        self.assertEqual(before, {p: p.read_bytes() for p in self.records.glob('*.json')})

    def test_damaged_external_update_cannot_reuse_stale_ownership(self):
        index = OwnershipIndex(self.records)
        with index.open() as ownership:
            self.assertTrue(ownership.matches([self.source]))
        (self.records / 'old.json').write_text('[]', encoding='utf-8')
        with self.assertRaisesRegex(ValueError, '执行记录格式无效'):
            with index.open():
                self.fail('Damaged records must block ownership decisions')
