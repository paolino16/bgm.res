"""Managed, isolated regression runs. See manager/REGRESSION.md."""
import argparse
import ctypes
import datetime as dt
import hashlib
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import time
import uuid
from pathlib import Path

PROJECT = Path(__file__).resolve().parents[1]
DEFAULT_MANIFEST = PROJECT / 'engine/tests/fixtures/regression/suites.json'
RUNS = PROJECT / '.desktop/test-runs'
OWNER = 'bgm-regression-v1'


def write_json(file, value):
    file.parent.mkdir(parents=True, exist_ok=True)
    temp = file.with_name(file.name + '.' + uuid.uuid4().hex + '.tmp')
    try:
        temp.write_text(json.dumps(value, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
        for attempt in range(7):
            try:
                temp.replace(file)
                break
            except PermissionError as error:
                if getattr(error, 'winerror', None) not in (5, 32, 33) or attempt == 6:
                    raise
                time.sleep(min(0.01 * 2 ** attempt, 0.2))
    finally:
        temp.unlink(missing_ok=True)


def alive(pid):
    if os.name != 'nt':
        try:
            os.kill(pid, 0)
            return True
        except ProcessLookupError:
            return False
        except PermissionError:
            return True
    from ctypes import wintypes
    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    kernel.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    kernel.OpenProcess.restype = wintypes.HANDLE
    kernel.GetExitCodeProcess.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)]
    kernel.CloseHandle.argtypes = [wintypes.HANDLE]
    handle = kernel.OpenProcess(0x1000, False, int(pid))
    if not handle:
        return ctypes.get_last_error() == 5
    try:
        code = wintypes.DWORD()
        return bool(kernel.GetExitCodeProcess(handle, ctypes.byref(code))) and code.value == 259
    finally:
        kernel.CloseHandle(handle)


def remove_inside(target, boundary):
    """Never recursively remove a resolved path outside its explicitly owned parent."""
    target, boundary = Path(target), Path(boundary).resolve()
    resolved = target.resolve()
    if target.is_symlink() or target.is_junction() or resolved == boundary or not resolved.is_relative_to(boundary):
        raise ValueError('Refusing cleanup outside managed workspace: ' + str(target))
    if target.exists():
        shutil.rmtree(target)


def owned_runs(root):
    root = Path(root)
    if not root.exists():
        return []
    result = []
    for folder in root.iterdir():
        if not folder.is_dir() or folder.is_symlink() or folder.is_junction():
            continue
        try:
            marker = json.loads((folder / 'run.json').read_text(encoding='utf-8'))
            if marker.get('owner') != OWNER or marker.get('id') != folder.name:
                continue
            result.append((folder, marker))
        except (OSError, ValueError):
            continue
    return sorted(result, key=lambda item: item[0].name, reverse=True)


def sync_report_state(folder, marker):
    file = folder / 'report.json'
    if not file.exists():
        return
    report = json.loads(file.read_text(encoding='utf-8'))
    report['state'] = marker['state']
    if marker.get('artifacts_pruned'):
        report['artifacts_pruned'] = True
    write_json(file, report)


def sweep(root=RUNS, keep_failures=5, keep_reports=20):
    runs = owned_runs(root)
    summary = {'abandoned': 0, 'workspaces_pruned': 0, 'reports_pruned': 0}
    failures = 0
    for folder, marker in runs:
        if marker.get('state') == 'running':
            if alive(marker['pid']):
                continue
            marker['state'] = 'abandoned'
            write_json(folder / 'run.json', marker)
            sync_report_state(folder, marker)
            summary['abandoned'] += 1
        if marker.get('keep_workdir'):
            continue
        failed = marker.get('state') != 'passed'
        if failed:
            failures += 1
        if not failed or failures > keep_failures:
            for name in ['work', 'logs']:
                path = folder / name
                if path.exists():
                    remove_inside(path, folder)
                    summary['workspaces_pruned'] += 1
            marker['artifacts_pruned'] = True
            write_json(folder / 'run.json', marker)
            sync_report_state(folder, marker)
    # Reports are small; keep the newest 20 plus every retained failure/pinned/active run.
    for index, (folder, _) in enumerate(runs):
        marker = json.loads((folder / 'run.json').read_text(encoding='utf-8'))
        if index >= keep_reports and marker.get('artifacts_pruned') and not marker.get('keep_workdir'):
            remove_inside(folder, root)
            summary['reports_pruned'] += 1
    return summary


def revision():
    def git(*args):
        return subprocess.run(['git', *args], cwd=PROJECT, capture_output=True, text=True, timeout=10)
    try:
        commit = git('rev-parse', 'HEAD').stdout.strip()
        dirty = bool(git('status', '--porcelain').stdout.strip())
        digest = hashlib.sha256()
        count = 0
        for relative in ['manager', 'engine/src', 'engine/tests', 'js', 'includes']:
            for file in sorted((PROJECT / relative).rglob('*')):
                if not file.is_file() or file.suffix.lower() not in ['.py', '.js', '.cjs', '.json', '.css', '.html', '.md']:
                    continue
                digest.update(str(file.relative_to(PROJECT)).replace('\\', '/').encode('utf-8'))
                digest.update(hashlib.sha256(file.read_bytes()).digest())
                count += 1
        return {'commit': commit, 'dirty': dirty, 'source_digest': digest.hexdigest(), 'source_files': count}
    except (OSError, subprocess.TimeoutExpired):
        return {'commit': None, 'dirty': None}


def case_environment(workspace, online=False):
    env = os.environ.copy()
    for key in ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'BGM_METADATA_PROXIES']:
        env.pop(key, None)
    for folder in ['temp', 'data', 'app-data', 'cache', 'home', 'output']:
        (workspace / folder).mkdir(parents=True)
    env.update(TEMP=str(workspace / 'temp'), TMP=str(workspace / 'temp'), TMPDIR=str(workspace / 'temp'),
               BGM_RENAME_DATA=str(workspace / 'data'), BGM_RES_DATA_DIR=str(workspace / 'app-data'),
               BGM_RENAME_PROJECT=str(PROJECT / 'engine'), BGM_REGRESSION_WORKSPACE=str(workspace),
               PYTHONDONTWRITEBYTECODE='1', PYTHONIOENCODING='utf-8', PYTHONUTF8='1',
               XDG_CACHE_HOME=str(workspace / 'cache'))
    # Never inherit a production config: this runner only creates isolated output locations.
    write_json(workspace / 'data/config.json', {'ai_enabled': False, 'log_level': 'ERROR',
               **{key: str(workspace / 'output' / key) for key in ['bangumi_path', 'movie_path', 'anime_path', 'anime_movie_path']}})
    env['PYTHONPATH'] = str(PROJECT / 'engine') + os.pathsep + env.get('PYTHONPATH', '')
    if not online:
        guards = PROJECT / 'manager/regression_guards'
        env['PYTHONPATH'] = str(guards) + os.pathsep + env.get('PYTHONPATH', '')
        env['NODE_OPTIONS'] = env.get('NODE_OPTIONS', '') + ' --require="' + (guards / 'network.cjs').as_posix() + '"'
    return env


def stop_tree(process):
    if process.poll() is not None:
        return
    if os.name == 'nt':
        subprocess.run(['taskkill', '/PID', str(process.pid), '/T', '/F'], capture_output=True,
                       creationflags=subprocess.CREATE_NO_WINDOW)
    else:
        os.killpg(process.pid, signal.SIGKILL)
    process.wait()


def run_case(case, folder, online, timeout, keep):
    ident = case['id']
    if not re.fullmatch(r'[a-zA-Z0-9_-]+', ident):
        raise ValueError('Unsafe case id: ' + ident)
    workspace = folder / 'work' / ident
    workspace.mkdir(parents=True)
    log = folder / 'logs' / (ident + '.log')
    log.parent.mkdir(exist_ok=True)
    command = [arg.replace('{python}', sys.executable).replace('{project}', str(PROJECT))
               .replace('{workspace}', str(workspace)) for arg in case['command']]
    cwd = (PROJECT / case.get('cwd', '.')).resolve()
    if not cwd.is_relative_to(PROJECT):
        raise ValueError('Case cwd must stay in the project')
    start = time.monotonic()
    status, code, error = 'failed', None, None
    process = None
    try:
        with log.open('w', encoding='utf-8') as output:
            process = subprocess.Popen(command, cwd=cwd, env=case_environment(workspace, online),
                       stdout=output, stderr=subprocess.STDOUT,
                       creationflags=subprocess.CREATE_NEW_PROCESS_GROUP | subprocess.CREATE_NO_WINDOW if os.name == 'nt' else 0,
                       start_new_session=os.name != 'nt')
            try:
                code = process.wait(timeout=timeout)
                status = 'passed' if code == 0 else 'failed'
            except subprocess.TimeoutExpired:
                stop_tree(process)
                status, error = 'timeout', 'Case exceeded ' + str(timeout) + ' seconds'
            except KeyboardInterrupt:
                stop_tree(process)
                raise
    except OSError as exc:
        error = str(exc)
    tail = log.read_text(encoding='utf-8', errors='replace').splitlines()[-12:]
    result = {'id': ident, 'suite': case.get('suite', 'custom'), 'status': status, 'exit_code': code,
              'seconds': round(time.monotonic() - start, 3), 'command': command, 'cwd': str(cwd),
              'error': error, 'summary': tail}
    if status == 'passed' and not keep:
        remove_inside(workspace, folder)
        log.unlink(missing_ok=True)
    else:
        result['workspace'] = str(workspace)
        result['log'] = str(log)
    return result


def run(cases, *, root=RUNS, online=False, keep=False, timeout=300, keep_failures=5, keep_reports=20):
    root = Path(root).resolve()
    root.mkdir(parents=True, exist_ok=True)
    sweep(root, keep_failures, keep_reports)
    ident = dt.datetime.now().strftime('%Y%m%d-%H%M%S') + '-' + uuid.uuid4().hex[:8]
    folder = root / ident
    folder.mkdir()
    marker = {'owner': OWNER, 'id': ident, 'pid': os.getpid(), 'state': 'running', 'keep_workdir': keep,
              'created_utc': dt.datetime.now(dt.timezone.utc).isoformat()}
    report = {**marker, 'code': revision(), 'online': online, 'python': sys.executable, 'cases': []}
    write_json(folder / 'run.json', marker)
    write_json(folder / 'report.json', report)
    try:
        for case in cases:
            result = run_case(case, folder, online, timeout, keep)
            report['cases'].append(result)
            write_json(folder / 'report.json', report)
            print(result['status'].upper() + ' ' + result['id'], flush=True)
        marker['state'] = 'passed' if all(c['status'] == 'passed' for c in report['cases']) else 'failed'
    except KeyboardInterrupt:
        marker['state'] = 'interrupted'
    except Exception as exc:
        marker['state'], report['error'] = 'failed', str(exc)
    finally:
        report.update(state=marker['state'], finished_utc=dt.datetime.now(dt.timezone.utc).isoformat(),
                      passed=sum(c['status'] == 'passed' for c in report['cases']),
                      failed=sum(c['status'] != 'passed' for c in report['cases']))
        write_json(folder / 'run.json', marker)
        write_json(folder / 'report.json', report)
        sweep(root, keep_failures, keep_reports)
    print('Report: ' + str(folder / 'report.json'), flush=True)
    return report, folder


def ensure_no_legacy_workers():
    if os.name == 'nt':
        query = "Get-CimInstance Win32_Process -Filter \"Name='python.exe' OR Name='pythonw.exe'\" | Where-Object {$_.CommandLine -match 'library-regression|bgm-regress-'} | Select-Object -ExpandProperty ProcessId"
        result = subprocess.run(['powershell', '-NoProfile', '-Command', query], capture_output=True, text=True,
                                timeout=20, creationflags=subprocess.CREATE_NO_WINDOW)
        if result.returncode:
            raise RuntimeError('Cannot verify legacy worker state; cleanup stopped')
        active = result.stdout.strip()
    else:
        result = subprocess.run(['ps', '-eo', 'pid=,args='], capture_output=True, text=True, check=True)
        active = '\n'.join(line for line in result.stdout.splitlines()
                           if 'python' in line and ('library-regression/' in line or 'bgm-regress-' in line))
    if active:
        raise RuntimeError('Legacy regression workers are still running; cleanup stopped: ' + active)


def cleanup_legacy(temp=None):
    """Only the retired bgm-regress-* format: empty fixtures and JSON/JSONL, no links."""
    ensure_no_legacy_workers()
    temp = Path(temp or os.environ.get('TEMP') or os.environ.get('TMPDIR') or '/tmp').resolve()
    candidates = []
    for folder in temp.glob('bgm-regress-*'):
        if folder.is_symlink() or folder.is_junction() or folder.resolve().parent != temp:
            raise ValueError('Unsafe legacy regression directory')
        files, size = 0, 0
        for parent, dirs, names in os.walk(folder, followlinks=False):
            for name in dirs + names:
                path = Path(parent) / name
                if path.is_symlink() or path.is_junction():
                    raise ValueError('Legacy directory contains a link: ' + str(path))
            for name in names:
                path = Path(parent) / name
                stat = path.stat()
                if stat.st_nlink != 1 or stat.st_size and path.suffix.lower() not in ['.json', '.jsonl']:
                    raise ValueError('Unexpected content in legacy regression directory: ' + str(path))
                files, size = files + 1, size + stat.st_size
        candidates.append({'path': str(folder), 'files': files, 'bytes': size})
    # Validation is complete for every candidate before the first directory is removed.
    write_json(RUNS / ('legacy-cleanup-' + dt.datetime.now().strftime('%Y%m%d-%H%M%S') + '.json'), {'directories': candidates})
    for item in candidates:
        remove_inside(Path(item['path']), temp)
    return {'directories': len(candidates), 'files': sum(c['files'] for c in candidates), 'bytes': sum(c['bytes'] for c in candidates)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--suite', default='all')
    parser.add_argument('--case', action='append', default=[])
    parser.add_argument('--online', action='store_true')
    parser.add_argument('--keep-workdir', action='store_true')
    parser.add_argument('--keep-failures', type=int, default=5)
    parser.add_argument('--keep-reports', type=int, default=20)
    parser.add_argument('--timeout', type=float, default=300)
    parser.add_argument('--list', action='store_true')
    parser.add_argument('--cleanup', action='store_true')
    parser.add_argument('--cleanup-legacy', action='store_true')
    parser.add_argument('command', nargs=argparse.REMAINDER, help='Optional custom command after --')
    args = parser.parse_args()
    if min(args.keep_failures, args.keep_reports) < 0 or args.timeout <= 0:
        parser.error('Retention must be nonnegative and timeout must be positive')
    if args.cleanup_legacy:
        print(json.dumps(cleanup_legacy(), ensure_ascii=False))
        return 0
    if args.cleanup:
        print(json.dumps(sweep(RUNS, args.keep_failures, args.keep_reports)))
        return 0
    cases = json.loads(DEFAULT_MANIFEST.read_text(encoding='utf-8'))['cases']
    if args.list:
        for case in cases:
            print(case['id'] + ' [' + case['suite'] + ']')
        return 0
    if args.command:
        command = args.command[1:] if args.command[0] == '--' else args.command
        cases = [{'id': 'custom', 'suite': 'custom', 'command': command}]
    else:
        requested = set(args.case)
        unknown = requested - {c['id'] for c in cases}
        if unknown:
            parser.error('Unknown case: ' + ', '.join(sorted(unknown)))
        cases = [c for c in cases if (args.suite == 'all' or c['suite'] == args.suite) and (not requested or c['id'] in requested)]
    if not cases:
        parser.error('No cases selected')
    report, _ = run(cases, online=args.online, keep=args.keep_workdir, timeout=args.timeout,
                    keep_failures=args.keep_failures, keep_reports=args.keep_reports)
    return 0 if report['state'] == 'passed' else 1


if __name__ == '__main__':
    raise SystemExit(main())
