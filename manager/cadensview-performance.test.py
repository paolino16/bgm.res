"""Validate the frozen-module adapter using the actual locally installed build."""
import argparse
import importlib.util
from pathlib import Path
import sys
import struct
import types
import unittest

spec = importlib.util.spec_from_file_location('adapter', Path(__file__).parent.parent/'js/cadensview-performance.py')
adapter = importlib.util.module_from_spec(spec)
spec.loader.exec_module(adapter)
options = argparse.ArgumentParser()
options.add_argument('exe')
args = options.parse_args()
EXE = Path(args.exe)
backup = EXE.with_name(EXE.name+'.bgm-performance-original')
ORIGINAL = (backup if backup.exists() else EXE).read_bytes()
worker = EXE.parent/'worker/app/t0/media.py'
worker_backup = worker.with_name(worker.name+'.bgm-performance-original')
SOURCE = (worker_backup if worker_backup.exists() else worker).read_text('utf-8')


class AdapterTests(unittest.TestCase):
    def test_archive_roundtrip_and_idempotence(self):
        modified, changed = adapter.patch_executable(ORIGINAL, SOURCE)
        self.assertTrue(changed)
        repeated, changed = adapter.patch_executable(modified, SOURCE)
        self.assertFalse(changed)
        self.assertEqual(repeated, modified)
        before = adapter.archive(ORIGINAL)
        after = adapter.archive(modified)
        self.assertEqual(ORIGINAL[:before[0]], modified[:after[0]])
        self.assertEqual([(e['name'], e['blob']) for e in before[-1] if e['name'] != 'PYZ.pyz'],
                         [(e['name'], e['blob']) for e in after[-1] if e['name'] != 'PYZ.pyz'])

    def test_only_bulk_hevc_and_h264_use_more_threads(self):
        namespace = {'os': types.SimpleNamespace(cpu_count=lambda:32)}
        exec(adapter.FUNCTION, namespace)
        configure = namespace['configure_video_decoder']
        for codec, bulk, expected in [('hevc', True, 24), ('hevc', False, 8), ('h264', True, 24), ('h264', False, 8), ('vp9', True, 8), ('av1', True, 8)]:
            stream = types.SimpleNamespace(codec_context=types.SimpleNamespace(name=codec))
            configure(stream, bulk=bulk)
            self.assertEqual(stream.codec_context.thread_count, expected)
            self.assertEqual(stream.thread_type, 'AUTO')
        namespace['os'].cpu_count=lambda:4
        configure(stream, bulk=True)
        self.assertEqual(stream.codec_context.thread_count, 4)

    def test_source_targets_only_bulk_calls(self):
        modified = adapter.adapted_source(SOURCE)
        self.assertIn('configure_video_decoder(stream, bulk=True)', modified)
        self.assertIn('configure_video_decoder(self.stream, bulk=self.sequential)', modified)
        compile(modified, 'optimized_media.py', 'exec')

    def test_existing_hevc_optimization_migrates_to_combined_policy(self):
        legacy = compile(adapter.adapted_source(SOURCE, adapter.LEGACY_FUNCTION), 't0/media.py', 'exec')
        updated, changed = adapter.patch_module(legacy, SOURCE)
        self.assertTrue(changed)
        expected = compile(adapter.adapted_source(SOURCE), 't0/media.py', 'exec')
        self.assertEqual(adapter.fingerprint(updated), adapter.fingerprint(expected))
        repeated, changed = adapter.patch_module(updated, SOURCE)
        self.assertFalse(changed)

    def test_unknown_versions_are_not_modified(self):
        with self.assertRaises(ValueError):
            adapter.adapted_source(SOURCE.replace('min(8, max(1', 'min(12, max(1'))
        with self.assertRaises(ValueError):
            adapter.patch_executable(ORIGINAL, SOURCE+'\nnew_unknown_behavior = True\n')

    def test_signed_executable_is_left_untouched(self):
        data = bytearray(ORIGINAL)
        optional = struct.unpack_from('<I', data, 0x3c)[0] + 24
        magic = struct.unpack_from('<H', data, optional)[0]
        directories = optional + (112 if magic == 0x20b else 96)
        struct.pack_into('<II', data, directories+4*8, len(data), 128)
        with self.assertRaisesRegex(ValueError, 'Signed executable'):
            adapter.patch_executable(bytes(data), SOURCE)


unittest.main(argv=[sys.argv[0]])
