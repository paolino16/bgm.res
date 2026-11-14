"""Regression coverage for the original parent/child retry model."""
import copy
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from src.integration_api import reviewing
from src.rename import plan_resolution as plans, subject_tasks, trans
from src.rename.task_schema import atomic_write


class SubjectRetryTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.tasks, self.records = self.root / 'task', self.root / 'record'
        self.tasks.mkdir(); self.records.mkdir()
        self.source = self.root / 'source'; self.source.mkdir()
        self.a, self.b = self.source / 'A.mkv', self.source / 'B.mkv'
        self.a.write_bytes(b'first'); self.b.write_bytes(b'second')
        self.work1, self.work2 = self.root / 'work1', self.root / 'work2'
        self.bindings = [dict(source=str(s), subject_id=sid, episode_id=int(sid),
                              episode=1, episode_type=0, category='episode')
                         for s, sid in ((self.a, '1'), (self.b, '2'))]
        self.task = dict(uuid='parent', path=str(self.source), name='Source', layout='bangumi',
                         subject_id='0', subject_ids=['1', '2'], source_files=[str(self.a), str(self.b)],
                         episode_bindings=self.bindings, subtitle_group='Group')
        self.context = dict(layout='bangumi', subject_id='0', name='Source',
                            work_path=str(self.root / 'unused'), subtitle_group='Group', episodes=[],
                            bindings=self.bindings, task_metadata=copy.deepcopy(self.task),
                            subjects={sid:dict(name='Work'+sid, work_path=str(work),
                                              episodes=[dict(id=int(sid), sort=1, type=0)])
                                      for sid, work in (('1', self.work1), ('2', self.work2))})
        for obj, name, value in ((plans, 'DATA_PATH', self.root), (plans, 'TASK_PATH', self.tasks),
                                 (plans, 'PLAN_PATH', self.root / 'rename_plans'),
                                 (trans, 'RECORD_PATH', self.records)):
            p = patch.object(obj, name, value); p.start(); self.addCleanup(p.stop)
        p = patch.object(trans.cm, 'get_config', return_value='复制'); p.start(); self.addCleanup(p.stop)
        p = patch.object(trans, 'logger'); p.start(); self.addCleanup(p.stop)

    def prepare(self):
        atomic_write(self.tasks / 'parent.json', self.task)
        worker = trans.Trans({self.a: self.work1 / 'A.mkv', self.b: self.work2 / 'B.mkv'},
                             'parent', self.source, plan_context=self.context, resolve_versions=False)
        with reviewing():
            worker.trans_file()
        plan = plans.load_plan('parent')
        checked = plans.check_saved_plan('parent', plan['revision'], plan['rows'])
        return plan, checked

    def execute(self, plan, checked):
        return plans.execute_saved_plan('parent', plan['revision'], plan['rows'], checked['token'])

    def read(self, directory, uid):
        return json.loads((directory / f'{uid}.json').read_bytes())

    def test_repeated_import_reuses_children_without_duplicate_outputs(self):
        for _ in range(2):
            plan, checked = self.prepare()
            self.assertFalse(checked['issues'])
            self.assertIsNone(self.execute(plan, checked))
        self.assertEqual(len(list(self.tasks.glob('*.json'))), 3)
        self.assertEqual(self.read(self.records, 'parent')['entries'], {})
        for sid, source in (('1', self.a), ('2', self.b)):
            child = subject_tasks.subject_task_uuid('parent', sid)
            self.assertEqual(set(self.read(self.records, child)['entries']), {str(source)})

    def test_changed_primary_reuses_existing_primary_child(self):
        self.assertIsNone(self.execute(*self.prepare()))
        self.task['subject_id'] = '2'
        self.context.update(subject_id='2', name='Work2', work_path=str(self.work2),
                            episodes=self.context['subjects']['2']['episodes'],
                            task_metadata=copy.deepcopy(self.task))
        self.assertIsNone(self.execute(*self.prepare()))
        self.assertEqual(len(list(self.tasks.glob('*.json'))), 3)
        self.assertEqual(self.read(self.records, 'parent')['entries'], {})
        self.assertEqual(set(self.read(self.records, subject_tasks.subject_task_uuid('parent', '2'))['entries']), {str(self.b)})

    def test_unrelated_collision_is_rejected_before_file_operations(self):
        child = subject_tasks.subject_task_uuid('parent', '2')
        atomic_write(self.tasks / f'{child}.json', {'uuid':child, 'subject_id':'2',
                                                  'migration':{'split_from':'unrelated'}})
        plan, checked = self.prepare()
        self.assertTrue(checked['issues'])
        self.assertIn('不属于本次拆分', self.execute(plan, checked))
        self.assertFalse(self.work1.exists())
        self.assertFalse(self.work2.exists())
        self.assertEqual(plans.load_plan('parent')['state'], 'pending')

    def test_child_pending_review_blocks_retry_before_files_change(self):
        self.assertIsNone(self.execute(*self.prepare()))
        child = subject_tasks.subject_task_uuid('parent', '2')
        atomic_write(self.root / 'rename_plans' / f'{child}.json', {'state':'pending'})
        target = Path(self.read(self.records, child)['entries'][str(self.b)]['target'])
        before = target.read_bytes()
        plan, checked = self.prepare()
        self.assertTrue(checked['issues'])
        self.assertIn('待审核', self.execute(plan, checked))
        self.assertEqual(target.read_bytes(), before)

    def test_metadata_failure_restores_files_and_allows_retry(self):
        plan, checked = self.prepare()
        parent_before = (self.tasks / 'parent.json').read_bytes()
        child = subject_tasks.subject_task_uuid('parent', '2')
        failing = self.records / f'{child}.json'
        original = subject_tasks.atomic_write
        def fail(path, value):
            if path == failing:
                raise OSError('injected metadata failure')
            return original(path, value)
        with patch.object(subject_tasks, 'atomic_write', side_effect=fail):
            self.assertIn('injected metadata failure', self.execute(plan, checked))
        self.assertEqual((self.tasks / 'parent.json').read_bytes(), parent_before)
        self.assertEqual(list(self.records.glob('*.json')), [])
        self.assertEqual(len(list(self.tasks.glob('*.json'))), 1)
        self.assertEqual(plans.load_plan('parent')['state'], 'pending')
        self.assertFalse(list(self.root.glob('work*/*.mkv')))
        self.assertIsNone(self.execute(plan, checked))

    def test_existing_child_unselected_files_survive_retry(self):
        self.assertIsNone(self.execute(*self.prepare()))
        child = subject_tasks.subject_task_uuid('parent', '2')
        extra = self.root / 'Extra.mkv'; output = self.work2 / 'Extra.mkv'
        extra.write_bytes(b'extra'); output.write_bytes(b'extra')
        record = self.read(self.records, child)
        record['entries'][str(extra)] = {'target':str(output)}
        atomic_write(self.records / f'{child}.json', record)
        self.assertIsNone(self.execute(*self.prepare()))
        self.assertIn(str(extra), self.read(self.records, child)['entries'])
        self.assertEqual(output.read_bytes(), b'extra')
