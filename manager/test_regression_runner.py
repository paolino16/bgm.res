import importlib.util
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('managed_regression', Path(__file__).with_name('regression.py'))
runner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runner)


class RegressionLifecycleTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)

    def case(self, ident, code):
        return {'id': ident, 'command': [sys.executable, '-c', code]}

    def test_success_cleans_workspace_and_failure_retains_only_its_own_case(self):
        code = "import os,pathlib; p=pathlib.Path(os.environ['BGM_REGRESSION_WORKSPACE']);(p/'artifact.json').write_text('{}')"
        report, folder = runner.run([self.case('pass', code), self.case('fail', code + ';raise SystemExit(2)')], root=self.root)
        self.assertEqual((report['passed'], report['failed'], report['state']), (1, 1, 'failed'))
        self.assertFalse((folder / 'work/pass').exists())
        self.assertTrue((folder / 'work/fail/artifact.json').exists())
        self.assertFalse((folder / 'logs/pass.log').exists())
        self.assertTrue((folder / 'logs/fail.log').exists())
        saved = json.loads((folder / 'report.json').read_text(encoding='utf-8'))
        self.assertIn('code', saved)
        self.assertEqual(len(saved['code']['source_digest']), 64)
        self.assertIn('command', saved['cases'][0])

    def test_explicit_keep_retains_successful_workspace(self):
        report, folder = runner.run([self.case('kept', 'print("kept")')], root=self.root, keep=True)
        runner.sweep(self.root, keep_failures=0, keep_reports=0)
        self.assertEqual(report['state'], 'passed')
        self.assertTrue((folder / 'work/kept').exists())

    def make_run(self, name, state, pid=99999999, keep=False):
        folder = self.root / name
        (folder / 'work').mkdir(parents=True)
        runner.write_json(folder / 'run.json', {'owner': runner.OWNER, 'id': name, 'pid': pid, 'state': state, 'keep_workdir': keep})
        runner.write_json(folder / 'report.json', {'state': state, 'cases': []})
        return folder

    def test_retention_and_abandoned_runs_never_touch_live_or_unowned_directories(self):
        old = self.make_run('001', 'failed')
        recent = self.make_run('002', 'failed')
        abandoned = self.make_run('003', 'running')
        live = self.make_run('004', 'running', os.getpid())
        unrelated = self.root / 'unowned'
        unrelated.mkdir()
        result = runner.sweep(self.root, keep_failures=2)
        self.assertEqual(result['abandoned'], 1)
        self.assertFalse((old / 'work').exists())
        self.assertTrue((recent / 'work').exists())
        self.assertTrue((abandoned / 'work').exists())
        self.assertTrue((live / 'work').exists())
        self.assertTrue(unrelated.exists())
        self.assertEqual(json.loads((abandoned / 'report.json').read_text())['state'], 'abandoned')
        self.assertTrue(json.loads((old / 'report.json').read_text())['artifacts_pruned'])

    def test_cleanup_refuses_paths_outside_its_boundary(self):
        boundary = self.root / 'owned'
        boundary.mkdir()
        external = self.root / 'external'
        external.mkdir()
        with self.assertRaises(ValueError):
            runner.remove_inside(external, boundary)
        self.assertTrue(external.exists())

    def test_timeout_preserves_failure_evidence(self):
        report, folder = runner.run([self.case('timeout', 'import time;time.sleep(30)')], root=self.root, timeout=0.2)
        self.assertEqual(report['cases'][0]['status'], 'timeout')
        self.assertTrue((folder / 'logs/timeout.log').exists())

    def test_offline_python_blocks_external_dns_but_allows_loopback(self):
        code = """import socket
try:
 socket.getaddrinfo('example.com',443)
except OSError as e:
 assert 'Offline regression' in str(e)
else:
 raise AssertionError('external DNS was allowed')
s=socket.socket();s.bind(('127.0.0.1',0));s.listen();c=socket.create_connection(s.getsockname());c.close();s.close()
"""
        report, _ = runner.run([self.case('network', code)], root=self.root)
        self.assertEqual(report['state'], 'passed')

    def test_offline_node_blocks_external_connection(self):
        case = {'id': 'node-network', 'command': ['node', '-e', "for(const host of ['example.com','127.example.com']){try{require('net').connect({host,port:443});process.exit(2);}catch(e){if(!e.message.includes('Offline regression'))throw e;}}try{require('dns').resolve4('example.com',()=>{});process.exit(2);}catch(e){if(!e.message.includes('Offline regression'))throw e;}"]}
        report, _ = runner.run([case], root=self.root)
        self.assertEqual(report['state'], 'passed')

    def test_legacy_cleanup_validates_every_directory_before_removing_any(self):
        legacy = self.root / 'bgm-regress-good'
        legacy.mkdir()
        (legacy / 'video.mkv').touch()
        (legacy / 'task.json').write_text('{}')
        other = self.root / 'bgm-regress-unexpected'
        other.mkdir()
        (other / 'video.mkv').write_bytes(b'not a test placeholder')
        with patch.object(runner, 'RUNS', self.root / 'reports'), patch.object(runner, 'ensure_no_legacy_workers'):
            with self.assertRaises(ValueError):
                runner.cleanup_legacy(self.root)
            self.assertTrue(legacy.exists())
            (other / 'video.mkv').unlink()
            result = runner.cleanup_legacy(self.root)
        self.assertEqual(result['directories'], 2)
        self.assertFalse(legacy.exists())
