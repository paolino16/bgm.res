import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from src.rename import subtitle_import as sub, subtitle_manage as manage, subtitle_reuse as reuse


class SubtitleReuseTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.records = self.root / 'records'
        self.records.mkdir()
        self.old, self.new = [], []
        for edition, files in (('old', self.old), ('new', self.new)):
            folder = self.root / edition
            folder.mkdir()
            entries = {}
            for index in range(2):
                raw = folder / f'original-{index}.mkv'
                video = folder / f'No guessed episode {index + 90}.mkv'
                raw.write_bytes(b'video'); video.write_bytes(b'video')
                entries[str(raw)] = {'target': str(video)}
                files.append(str(video))
            (self.records / (edition + '.json')).write_text(json.dumps({'entries': entries}))
        for name, value in (('DATA_PATH', self.root), ('RECORD_PATH', self.records)):
            self.enterContext(patch.object(sub, name, value))
        self.enterContext(patch.object(sub, 'get_record', side_effect=lambda task:
            json.loads((self.records / (task + '.json')).read_text())))
        self.body = {'ids': ['old', 'new'], 'videos': self.old + self.new,
                     'source_videos': self.old, 'target_videos': self.new,
                     'chapters': [{'id': 'EP1', 'number': 1, 'videos': [self.old[0], self.new[1]]},
                                  {'id': 'EP2', 'number': 2, 'videos': [self.old[1], self.new[0]]}]}
        for video in self.old:
            for suffix in ('.chs.Group.ass', '.cht.Group.srt'):
                Path(video).with_suffix(suffix).write_bytes((video + suffix).encode())

    def test_whole_season_uses_chapters_not_filename_numbers_and_preserves_languages(self):
        plan = reuse.preview(self.body)
        self.assertEqual((plan['matched'], len(plan['rows']), plan['skipped']), (2, 4, []))
        result = reuse.execute({**self.body, 'token': plan['token']})
        self.assertEqual(result['count'], 4)
        for old, new in zip(self.old, reversed(self.new)):
            for suffix in ('.chs.Group.ass', '.cht.Group.srt'):
                self.assertEqual(Path(new).with_suffix(suffix).read_bytes(), Path(old).with_suffix(suffix).read_bytes())
        self.assertEqual(reuse.preview(self.body)['rows'], [])
        self.assertTrue(all('同名' in row['reason'] for row in reuse.preview(self.body)['skipped']))
        self.assertEqual(len(manage.records(['new'])['new']['entries']), 6)

    def test_unrelated_external_subtitles_coexist_without_replacement(self):
        existing = Path(self.new[0]).with_suffix('.en.srt')
        existing.write_bytes(b'keep')
        plan = reuse.preview(self.body)
        self.assertEqual(len(plan['rows']), 4)
        self.assertEqual(plan['skipped'], [])
        reuse.execute({**self.body, 'token': plan['token']})
        self.assertEqual(existing.read_bytes(), b'keep')

    def test_changes_after_preview_require_another_preview(self):
        for change in ('target', 'source'):
            with self.subTest(change=change):
                plan = reuse.preview(self.body)
                file = Path(self.new[0]).with_suffix('.chs.Group.ass') if change == 'target' else Path(self.old[0]).with_suffix('.chs.Group.ass')
                file.write_bytes(b'changed')
                with self.assertRaisesRegex(ValueError, '重新预览'):
                    reuse.execute({**self.body, 'token': plan['token']})
                if change == 'target':
                    file.unlink()
        self.assertFalse(Path(self.new[1]).with_suffix('.chs.Group.ass').exists())

    def test_overlap_and_unregistered_versions_are_rejected(self):
        for changes in ({'target_videos': self.old}, {'source_videos': [str(self.root / 'outside.mkv')]}):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                reuse.preview({**self.body, **changes})

    def test_missing_and_ambiguous_chapters_are_skipped(self):
        chapters = [{'id': 'EP1', 'videos': [self.old[0]]},
                    {'id': 'EP2', 'videos': [*self.old, self.new[0]]}]
        plan = reuse.preview({**self.body, 'chapters': chapters})
        self.assertEqual(len(plan['skipped']), 2)
        self.assertEqual(plan['rows'], [])

    def test_no_replace_guard_never_recycles_an_existing_target(self):
        source = Path(self.old[0]).with_suffix('.chs.Group.ass')
        target = Path(self.new[0]).with_suffix('.chs.Group.ass')
        target.write_bytes(b'keep')
        with patch.object(manage, 'recycle_batch') as recycle:
            with self.assertRaisesRegex(ValueError, '不会覆盖'):
                manage.execute({**self.body, 'no_replace': True,
                                'rows': [{'source': str(source), 'video': self.new[0], 'suffix': 'chs.Group'}]})
            recycle.assert_not_called()
        self.assertEqual(target.read_bytes(), b'keep')

    def test_overwrite_requires_explicit_choice_and_preserves_other_subtitles(self):
        target = Path(self.new[0]).with_suffix('.chs.Group.ass')
        target.write_bytes(b'old subtitle')
        unrelated = Path(self.new[0]).with_suffix('.en.srt')
        unrelated.write_bytes(b'keep')
        plan = reuse.preview(self.body)
        self.assertEqual(len(plan['conflicts']), 1)
        self.assertEqual(plan['matched'], 2)
        self.assertEqual(len(plan['rows']), 3)
        chosen = {**self.body, 'overwrite': True}
        with self.assertRaisesRegex(ValueError, '重新预览'):
            reuse.execute({**chosen, 'token': plan['token']})
        plan = reuse.preview(chosen)
        self.assertEqual(plan['matched'], 2)
        execute = manage.execute
        recycled = []
        def recycle(files):
            recycled.extend(files)
            for file in files:
                file.unlink()
        with patch.object(manage, 'execute', side_effect=lambda body: execute(body, recycle=recycle)):
            reuse.execute({**chosen, 'token': plan['token']})
        self.assertEqual(target.read_bytes(), Path(self.old[1]).with_suffix('.chs.Group.ass').read_bytes())
        self.assertIn(target, recycled)
        self.assertEqual(unrelated.read_bytes(), b'keep')

    def test_no_overwrite_copies_nonconflicting_files_in_the_same_episode(self):
        target = Path(self.new[0]).with_suffix('.chs.Group.ass')
        target.write_bytes(b'keep existing simplified')
        plan = reuse.preview(self.body)
        self.assertEqual(len(plan['rows']), 3)
        reuse.execute({**self.body, 'token': plan['token']})
        self.assertEqual(target.read_bytes(), b'keep existing simplified')
        self.assertEqual(Path(self.new[0]).with_suffix('.cht.Group.srt').read_bytes(),
                         Path(self.old[1]).with_suffix('.cht.Group.srt').read_bytes())

    def test_changed_collision_after_overwrite_preview_requires_preview_again(self):
        target = Path(self.new[0]).with_suffix('.chs.Group.ass')
        target.write_bytes(b'old subtitle')
        chosen = {**self.body, 'overwrite': True}
        plan = reuse.preview(chosen)
        target.write_bytes(b'externally changed subtitle')
        with self.assertRaisesRegex(ValueError, '重新预览'):
            reuse.execute({**chosen, 'token': plan['token']})
        self.assertEqual(target.read_bytes(), b'externally changed subtitle')

    def test_idx_sub_pair_is_preserved(self):
        for extension in ('.idx', '.sub'):
            Path(self.old[0]).with_suffix('.ja' + extension).write_bytes(b'bitmap')
        plan = reuse.preview(self.body)
        reuse.execute({**self.body, 'token': plan['token']})
        for extension in ('.idx', '.sub'):
            self.assertEqual(Path(self.new[1]).with_suffix('.ja' + extension).read_bytes(), b'bitmap')


if __name__ == '__main__':
    unittest.main()
