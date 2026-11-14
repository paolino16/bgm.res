import tempfile
import unittest
from pathlib import Path

from src.rename.plan_resolution import build_adjusted_mapping
from src.rename.bangumi_native import collection_episodes, collection_range


class CollectionTests(unittest.TestCase):
    def test_different_collections_of_same_work_have_distinct_targets(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            videos = [root / 'first.mkv', root / 'second.mkv']
            for video in videos:
                video.touch()
            episodes = [{'id': i, 'type': 0, 'sort': i} for i in range(1, 7)]
            rows = [{'source': str(video), 'original_target': '', 'category': 'unresolved'} for video in videos]
            plan = {'rows': rows, 'mapping': {}, 'context': {
                'layout': 'bangumi', 'subject_id': '1', 'name': 'Show',
                'work_path': str(root / 'library'), 'subtitle_group': 'Group', 'episodes': episodes}}
            edited = [dict(rows[0], category='collection', episode_ids=[1, 2, 3]),
                      dict(rows[1], category='collection', episode_ids=[4, 5, 6])]
            mapping, _ = build_adjusted_mapping(plan, edited)
            self.assertEqual(mapping[videos[0]].name, 'Show EP01-03 [Group].mkv')
            self.assertEqual(mapping[videos[1]].name, 'Show EP04-06 [Group].mkv')

    def test_collection_ranges_preserve_gaps_types_and_decimals(self):
        def episodes(values):
            return [{'type': 0, 'sort': value} for value in values]
        self.assertEqual(collection_range(episodes([26, 25])), 'EP25-26')
        self.assertEqual(collection_range(episodes([1, 2, 3, 5, 7, 8])), 'EP01-03+EP05+EP07-08')
        self.assertEqual(collection_range(episodes([1, 1.5, 2]) + [{'type': 1, 'sort': 1}, {'type': 1, 'sort': 2}]), 'EP01+EP01.5+EP02+SP01-02')

    def test_collection_and_subtitle_live_under_main_work(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            video = root / 'combined.mkv'
            video.touch()
            subtitle = root / 'combined.chs.ass'
            subtitle.touch()
            episodes = [{'id': 11, 'type': 0, 'sort': 1}, {'id': 12, 'type': 0, 'sort': 2}]
            row = {'source': str(video), 'original_target': '', 'category': 'unresolved'}
            plan = {'rows': [row], 'mapping': {}, 'context': {
                'layout': 'bangumi', 'subject_id': '1', 'name': '再见绝望先生',
                'work_path': str(root / 'library'), 'subtitle_group': 'Group', 'episodes': episodes}}
            edited = dict(row, category='collection', episode_ids=[12, 11])
            mapping, skipped = build_adjusted_mapping(plan, [edited])
            target = root / 'library' / '合集' / '再见绝望先生 EP01-02 [Group].mkv'
            self.assertEqual(mapping[video], target)
            self.assertEqual(mapping[subtitle], target.with_suffix('.chs.ass'))
            self.assertFalse(skipped)
            edited['episode_ids'] = [11, 99]
            with self.assertRaises(ValueError):
                build_adjusted_mapping(plan, [edited])

    def test_collection_requires_multiple_distinct_known_chapters(self):
        subject = {'episodes': [{'id': 1, 'type': 0, 'sort': 1}]}
        for ids in ([], [1], [1, 1], [1, 2]):
            with self.subTest(ids=ids), self.assertRaises(ValueError):
                collection_episodes(subject, {'episode_ids': ids})
