"""Apply a backed-up H.264/HEVC decoder change to the frozen GUI and its worker.

Run using the application's Python 3.12. No model, frame sampling, timestamps,
resize interpolation, inference settings or cut thresholds are changed.
"""
import argparse
import json
import marshal
from pathlib import Path
import struct
import sys
import types
import zlib

MAGIC = b'MEI\014\013\012\013\016'
COOKIE = struct.Struct('!8sIIII64s')
ENTRY = struct.Struct('!IIIIBc')
LEGACY_MARKER = 'bgm.res HEVC bulk decoder threads v2'
MARKER = 'bgm.res H264 HEVC bulk decoder threads v3'
FUNCTION = '''def configure_video_decoder(stream, bulk=False):
    """bgm.res H264 HEVC bulk decoder threads v3"""
    stream.thread_type = "AUTO"
    limit = 24 if bulk and stream.codec_context.name in ("hevc", "h264") else 8
    stream.codec_context.thread_count = min(limit, max(1, os.cpu_count() or 4))
'''
LEGACY_FUNCTION = FUNCTION.replace(MARKER, LEGACY_MARKER).replace('stream.codec_context.name in ("hevc", "h264")', 'stream.codec_context.name == "hevc"')


def archive(data):
    cookie_pos = data.rfind(MAGIC)
    if cookie_pos < 0:
        raise ValueError('PyInstaller archive not found')
    magic, size, offset, length, version, library = COOKIE.unpack_from(data, cookie_pos)
    if version != 312 or sys.version_info[:2] != (3, 12):
        raise ValueError('This adapter requires the bundled Python 3.12')
    start = cookie_pos + COOKIE.size - size
    toc = data[start+offset:start+offset+length]
    entries, i = [], 0
    while i < len(toc):
        length, pos, compressed, uncompressed, flag, kind = ENTRY.unpack_from(toc, i)
        if length < ENTRY.size or i+length > len(toc):
            raise ValueError('Invalid archive table')
        name_bytes = toc[i+ENTRY.size:i+length]
        entries.append(dict(name=name_bytes.rstrip(b'\0').decode(), name_bytes=name_bytes,
                            blob=data[start+pos:start+pos+compressed], uncompressed=uncompressed,
                            flag=flag, kind=kind, length=length))
        i += length
    return start, cookie_pos, version, library, entries


def fingerprint(value):
    if not isinstance(value, types.CodeType):
        return value
    return (value.co_code, tuple(fingerprint(item) for item in value.co_consts),
            value.co_names, value.co_varnames, value.co_freevars, value.co_cellvars,
            value.co_argcount, value.co_posonlyargcount, value.co_kwonlyargcount,
            value.co_flags, value.co_exceptiontable)


def adapted_source(source, function=FUNCTION):
    original = 'def configure_video_decoder(stream):\n    stream.thread_type = "AUTO"\n    stream.codec_context.thread_count = min(8, max(1, os.cpu_count() or 4))\n'
    if source.count(original) != 1 or source.count('        configure_video_decoder(stream)') != 1 or source.count('        configure_video_decoder(self.stream)') != 1:
        raise ValueError('Unrecognized media module; refusing modification')
    return (source.replace(original, function)
            .replace('        configure_video_decoder(stream)', '        configure_video_decoder(stream, bulk=True)')
            .replace('        configure_video_decoder(self.stream)', '        configure_video_decoder(self.stream, bulk=self.sequential)'))


def patch_module(code, source):
    function = next(item for item in code.co_consts if isinstance(item, types.CodeType) and item.co_name == 'configure_video_decoder')
    modified = compile(adapted_source(source), code.co_filename, 'exec', optimize=0)
    if MARKER in function.co_consts:
        if fingerprint(code) != fingerprint(modified):
            raise ValueError('Existing optimization differs from the expected adapter; refusing modification')
        return code, False
    original_source = adapted_source(source, LEGACY_FUNCTION) if LEGACY_MARKER in function.co_consts else source
    original = compile(original_source, code.co_filename, 'exec', optimize=0)
    if fingerprint(code) != fingerprint(original):
        raise ValueError('Frozen GUI media module differs from worker source; refusing modification')
    return modified, True


def patch_executable(data, source):
    if data[:2] == b'MZ':
        optional = struct.unpack_from('<I', data, 0x3c)[0] + 24
        magic = struct.unpack_from('<H', data, optional)[0]
        directories = optional + (112 if magic == 0x20b else 96)
        certificate_offset, certificate_size = struct.unpack_from('<II', data, directories+4*8)
        if certificate_offset or certificate_size:
            raise ValueError('Signed executable left unmodified')
    start, cookie_pos, version, library, entries = archive(data)
    pyz = next(entry for entry in entries if entry['name'] == 'PYZ.pyz')
    old = zlib.decompress(pyz['blob']) if pyz['flag'] else pyz['blob']
    if old[:4] != b'PYZ\0':
        raise ValueError('Invalid Python archive')
    toc_offset = struct.unpack('!i', old[8:12])[0]
    original_toc = marshal.loads(old[toc_offset:])
    toc = dict(original_toc)
    kind, pos, length = toc['t0.media']
    original_code = marshal.loads(zlib.decompress(old[pos:pos+length]))
    modified_code, changed = patch_module(original_code, source)
    if not changed:
        return data, False
    encoded = zlib.compress(marshal.dumps(modified_code))
    payload = old[:toc_offset] + encoded
    toc['t0.media'] = (kind, toc_offset, len(encoded))
    new_toc = list(toc.items()) if isinstance(original_toc, list) else toc
    new = payload[:8] + struct.pack('!i', len(payload)) + payload[12:] + marshal.dumps(new_toc)
    pyz['blob'] = zlib.compress(new) if pyz['flag'] else new
    pyz['uncompressed'] = len(new)
    blocks, table, offset = [], [], 0
    for entry in entries:
        blob = entry['blob']
        blocks.append(blob)
        table.append(ENTRY.pack(entry['length'], offset, len(blob), entry['uncompressed'],
                                entry['flag'], entry['kind']) + entry['name_bytes'])
        offset += len(blob)
    toc_bytes = b''.join(table)
    size = offset + len(toc_bytes) + COOKIE.size
    rebuilt = (data[:start] + b''.join(blocks) + toc_bytes +
               COOKIE.pack(MAGIC, size, offset, len(toc_bytes), version, library) +
               data[cookie_pos+COOKIE.size:])
    # Validate the rebuilt archive and the exact instruction sequence before publishing it.
    _, _, _, _, verify_entries = archive(rebuilt)
    verify_pyz = next(entry for entry in verify_entries if entry['name'] == 'PYZ.pyz')
    verify_blob = zlib.decompress(verify_pyz['blob']) if verify_pyz['flag'] else verify_pyz['blob']
    verify_toc = dict(marshal.loads(verify_blob[struct.unpack('!i', verify_blob[8:12])[0]:]))
    _, p, n = verify_toc['t0.media']
    verify_code = marshal.loads(zlib.decompress(verify_blob[p:p+n]))
    assert verify_code == modified_code
    assert [(k, v) for k, v in toc.items() if k != 't0.media'] == [(k, v) for k, v in dict(original_toc).items() if k != 't0.media']
    return rebuilt, True


def replace_backed_up(file, contents):
    backup = file.with_name(file.name+'.bgm-performance-original')
    if not backup.exists():
        with backup.open('xb') as stream:
            stream.write(file.read_bytes())
    temporary = file.with_name(file.name+'.bgm-performance-tmp')
    try:
        with temporary.open('xb') as stream:
            stream.write(contents)
        temporary.replace(file)
    finally:
        temporary.unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('executable')
    parser.add_argument('--output-exe', help='Build an isolated test executable without touching the live one')
    args = parser.parse_args()
    exe = Path(args.executable).resolve()
    worker_file = exe.parent/'worker/app/t0/media.py'
    source = worker_file.read_text('utf-8')
    original_source = source
    if MARKER in source or LEGACY_MARKER in source:
        original_source = worker_file.with_name(worker_file.name+'.bgm-performance-original').read_text('utf-8')
    worker_source = adapted_source(original_source)
    if source not in (original_source, worker_source, adapted_source(original_source, LEGACY_FUNCTION)):
        raise ValueError('Worker module has unknown local changes; refusing modification')
    changed, update = patch_executable(exe.read_bytes(), original_source)
    if args.output_exe:
        output = Path(args.output_exe).resolve()
        if output == exe or output.exists():
            raise ValueError('Test output must be a new file')
        output.write_bytes(changed)
        print(json.dumps(dict(output=str(output), changed=update)))
        return
    compile(worker_source, str(worker_file), 'exec')
    if worker_source != source:
        replace_backed_up(worker_file, worker_source.encode('utf-8'))
    pending = False
    if update:
        try:
            replace_backed_up(exe, changed)
        except PermissionError:
            # Windows may still have the GUI image mapped. Its worker can be
            # optimized now; retry the GUI patch after the application exits.
            pending = True
    print(json.dumps(dict(applied=True, hevc_bulk_threads=24, h264_bulk_threads=24, other_threads=8,
                          executable_changed=update and not pending, worker_changed=worker_source != source,
                          needs_restart=pending)))


if __name__ == '__main__':
    main()
