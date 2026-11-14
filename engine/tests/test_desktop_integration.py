import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from src.integration_api import recognize, reviewing, preview_only
from src.rename import trans, plan_resolution as plans
from src.rename.process import Rename


class DesktopPreviewTests(unittest.TestCase):
    def test_retry_of_single_file_from_old_split_only_scans_that_video_and_companions(self):
        from src.rename.source_scan import selected_paths

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            ova = root / 'OVA.mkv'
            subtitle = root / 'OVA.chs.ass'
            other = root / 'Show.mkv'
            for file in (ova, subtitle, other):
                file.touch()
            task = {'path': str(ova), 'source_files': list(map(str, (ova, subtitle, other)))}

            def check_scope(*args):
                self.assertEqual(selected_paths(), (ova, subtitle))

            with patch.object(Rename, '__init__', return_value=None), \
                 patch.object(Rename, 'process', autospec=True, side_effect=check_scope), \
                 patch('src.integration_api.read_task', return_value=task), \
                 patch('src.rename.review_rollback.begin'), patch('src.rename.review_rollback.seal'):
                recognize({'id': 'ova'})

    def test_flat_torrent_title_uses_automatic_search_on_import_and_retry(self):
        title = '[philosophy-raws][Samurai Champloo]'
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            files = [root / f'{title}[{episode:02d}][1080p].mkv' for episode in (1, 2)]
            for file in files:
                file.touch()
            files = list(map(str, files))
            queries = []

            def search_candidates(worker, path, is_anime, is_movie, task_id, name, *args):
                self.assertEqual(path, root)
                queries.append(worker.build_search_candidates(path, name))

            with patch.object(Rename, '__init__', return_value=None), \
                 patch.object(Rename, 'process', autospec=True, side_effect=search_candidates), \
                 patch('src.integration_api.task_path', return_value=root / 'missing.json'), \
                 patch.object(plans, 'load_plan', return_value=None), \
                 patch('src.rename.review_rollback.begin'), patch('src.rename.review_rollback.seal'):
                initial = recognize({'torrent': 'a' * 40, 'path': str(root), 'files': files, 'title': title})
                old_task = {'path': str(root), 'source_files': files, 'name': title, 'error': 'search failed'}
                with patch('src.integration_api.read_task', side_effect=lambda _: old_task.copy()):
                    recognize({'id': initial['task_id']})
                    recognize({'id': initial['task_id'], 'changes': {'name': title}})
                self.assertEqual(queries, [[('Samurai Champloo', 0)], [('Samurai Champloo', 0)], [(title, 0)]])

    def test_preview_preserves_source_existing_output_and_record_until_explicit_execution(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / 'source' / 'Show 01.mkv'
            target = root / 'library' / 'Season 1' / 'Show S01E01.mkv'
            source.parent.mkdir(); target.parent.mkdir(parents=True)
            source.write_bytes(b'new-video'); target.write_bytes(b'old-video')
            records = root / 'record'; records.mkdir()
            record = records / 'preview.json'
            old_record = {'entries': {str(source): {'target': str(target)}}}
            record.write_text(json.dumps(old_record), encoding='utf-8')
            tasks=root/'tasks'; tasks.mkdir()
            (tasks/'preview.json').write_text(json.dumps({'uuid':'preview','path':str(source.parent),'name':'Show','layout':'legacy'}),encoding='utf-8')
            with patch.object(trans, 'RECORD_PATH', records), patch.object(plans, 'TASK_PATH', tasks), patch.object(plans, 'PLAN_PATH', root / 'plans'), patch.object(trans.cm, 'get_config', return_value='复制'):
                worker = trans.Trans({source: target}, 'preview', source.parent,
                    plan_context={'work_path': str(target.parent.parent), 'name': 'Show', 'is_movie': False})
                with reviewing():
                    self.assertIn('待审核', worker.trans_file())
                self.assertFalse(preview_only())
                plan = plans.load_plan('preview')
                self.assertEqual(plan['state'], 'pending')
                self.assertEqual(source.read_bytes(), b'new-video')
                self.assertEqual(target.read_bytes(), b'old-video')
                self.assertEqual(json.loads(record.read_text(encoding='utf-8')), old_record)
                checked=plans.check_saved_plan('preview',plan['revision'],plan['rows'])
                self.assertFalse(checked['issues'])
                self.assertEqual(target.read_bytes(),b'old-video')
                self.assertIsNone(plans.execute_saved_plan('preview',plan['revision'],plan['rows'],checked['token']))
                self.assertEqual(target.read_bytes(),b'new-video')
                self.assertEqual(source.read_bytes(),b'new-video')
                self.assertEqual(plans.load_plan('preview')['state'],'completed')

    def test_preview_flag_is_scoped_even_on_error(self):
        self.assertFalse(preview_only())
        with self.assertRaises(RuntimeError):
            with reviewing():
                self.assertTrue(preview_only())
                raise RuntimeError('failure')
        self.assertFalse(preview_only())
