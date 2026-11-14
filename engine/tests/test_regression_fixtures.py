import json
import tempfile
import unittest
from pathlib import Path
from src.rename.process import Rename


class FixedTitleRegressionTests(unittest.TestCase):
    def test_frozen_title_cases(self):
        fixture = Path(__file__).parent / 'fixtures/regression/title-cases.json'
        cases = json.loads(fixture.read_text(encoding='utf-8'))['cases']
        worker = Rename.__new__(Rename)
        with tempfile.TemporaryDirectory() as temp:
            for case in cases:
                with self.subTest(case=case['id']):
                    folder = Path(temp) / case['folder']
                    folder.mkdir(exist_ok=True)
                    self.assertEqual(list(worker.build_search_candidates(folder)[0]), case['expected_query'])
                    if 'expected_group' in case:
                        self.assertEqual(worker.get_subtitle_group(folder), case['expected_group'])
