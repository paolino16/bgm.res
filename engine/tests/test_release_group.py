import tempfile
from pathlib import Path
import unittest
from src.rename.release_group import release_group, strip_release_groups
from src.rename.process import Rename


class ReleaseGroupTests(unittest.TestCase):
    def test_search_strips_whole_group_labels_and_boundary_signers(self):
        for source in (
            '[AI-Raws][A Hundred Scenes of Awajima]',
            'AI-Raws - A Hundred Scenes of Awajima',
            'ai_raws.A Hundred Scenes of Awajima',
            'A Hundred Scenes of Awajima - VCB-Studio',
            'A Hundred Scenes of Awajima (LoliHouse)',
            '\u3010\u55b5\u840c\u5976\u8336\u5c4b&LoliHouse\u3011 A Hundred Scenes of Awajima',
            '[New-Raws] A Hundred Scenes of Awajima',
        ):
            with self.subTest(source=source):
                cleaned = strip_release_groups(source)
                self.assertIn(cleaned, ('A Hundred Scenes of Awajima', '[A Hundred Scenes of Awajima]'))

    def test_search_keeps_title_words_and_unknown_subtitles(self):
        for title in ('AI no Utagoe', 'Raws of the World', 'Show - AfterStory',
                      'Show [AfterStory]', 'Show (AI-Raws Adventure)',
                      'An AI-Raws Story', 'Ani no Tomodachi'):
            with self.subTest(title=title):
                self.assertEqual(strip_release_groups(title), title)

    def test_automatic_queries_remove_groups_without_losing_title_context(self):
        worker = Rename.__new__(Rename)
        with tempfile.TemporaryDirectory() as tmp:
            for source, expected in (
                ('AI-Raws - A Hundred Scenes of Awajima', ('A Hundred Scenes of Awajima', 0)),
                ('[AI-Raws][VCB-Studio][A Hundred Scenes of Awajima][2026][1080p]',
                 ('A Hundred Scenes of Awajima', 2026)),
                ('[AI-Raws][VCB-Studio][A Hundred Scenes of Awajima][1080p]',
                 ('A Hundred Scenes of Awajima', 0)),
                ('[LoliHouse][A Hundred Scenes of Awajima][AI-Raws]',
                 ('A Hundred Scenes of Awajima', 0)),
                ('Show S02 (2026) - VCB-Studio', ('Show S02', 2026)),
                ('Show [LoliHouse]', ('Show', 0)),
            ):
                with self.subTest(source=source):
                    folder = Path(tmp) / source
                    folder.mkdir()
                    candidates = worker.build_search_candidates(folder)
                    self.assertEqual(candidates[0], expected)
                    self.assertTrue(all(not any(group.casefold() in title.casefold()
                                               for group in ('AI-Raws', 'VCB-Studio', 'LoliHouse'))
                                        for title, _ in candidates))
            self.assertEqual(worker.build_search_candidates(folder, 'AI-Raws Custom Title'),
                             [('AI-Raws Custom Title', 0)])
            video = Path(tmp) / 'AI-Raws - A Hundred Scenes of Awajima [01][1080p].mkv'
            video.touch()
            self.assertEqual(worker.build_search_candidates(video), [('A Hundred Scenes of Awajima', 0)])

    def test_clannad_signer_after_technical_block(self):
        title = 'Clannad Movie 2007 [DVD 720x480p AVC FLAC] - mawen1250'
        self.assertEqual(release_group(title), 'mawen1250')
        self.assertEqual(release_group(title + '.mkv'), 'mawen1250')

    def test_trailing_bracket_signer_after_bdrip(self):
        for suffix in ('', '.mkv'):
            self.assertEqual(release_group('[BDrip] Awajima Hyakkei S01 [7³ACG]' + suffix), '7³ACG')
        self.assertEqual(release_group('[BDRip] Show 【7³ACG】'), '7³ACG')
        for label in ('1080p', 'ABCDEF12', '01', 'NCOP', 'SP01'):
            self.assertEqual(release_group(f'[BDrip] Show [{label}]'), '')
        self.assertEqual(release_group('Show [AfterStory]'), '')

    def test_metadata_is_not_a_group(self):
        for name in ('Clannad [BluRay&DVD x264-Hi10P FLAC]',
                     '[1080p] Clannad', '[01] Clannad', '[ABCDEF12] Clannad',
                     '[NCOP] Clannad', 'Clannad - AfterStory'):
            with self.subTest(name=name):
                self.assertEqual(release_group(name), '')

    def test_leading_groups_and_punctuation(self):
        for group in ('VCB-Studio', 'XKsub&SweetSub&VCB-Studio', 'Moozzi2', 'ANi'):
            self.assertEqual(release_group(f'[{group}] Minami-ke [Ma10p_1080p]'), group)

    def test_file_evidence_and_conflicting_groups(self):
        worker = Rename.__new__(Rename)
        with tempfile.TemporaryDirectory() as directory:
            folder = Path(directory) / 'Clannad [BluRay x264 FLAC]'
            folder.mkdir()
            (folder / '[VCB-Studio] Clannad [01].mkv').touch()
            self.assertEqual(worker.get_subtitle_group(folder), 'VCB-Studio')
            (folder / '[OtherGroup] Clannad [02].mkv').touch()
            self.assertEqual(worker.get_subtitle_group(folder), '')

    def test_retry_discards_old_encoding_group_but_keeps_user_group(self):
        worker = Rename.__new__(Rename)
        path = Path('Clannad Movie 2007 [DVD 720x480p AVC FLAC] - mawen1250')
        self.assertEqual(worker.resolve_subtitle_group(path, 'DVD 720x480p AVC FLAC'), 'mawen1250')
        self.assertEqual(worker.resolve_subtitle_group(path, 'MyGroup'), 'MyGroup')
