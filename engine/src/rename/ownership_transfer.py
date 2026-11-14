"""Replace active mappings only after the new file operation succeeds."""
import copy
import os
import uuid
from pathlib import Path

from .record_ownership import OwnershipIndex, key, targets
from .task_schema import atomic_write
from ..utils.utils import extract_record_entries


def replacement(worker):
    sources = {key(source) for source in worker.R}
    if len(sources) != len(worker.R):
        raise ValueError('同一个源文件不能同时生成多条整理映射')
    destinations = set(worker.R.values())
    if worker.mode == '链接':
        destinations.update(worker._build_mirror_target_path(source, target)
                            for source, target in worker.R.items()
                            if worker._should_use_mirror_link(source, target))
    output_keys = {key(path) for path in destinations}
    own = worker._load_record(worker.record_path)
    replaced_sources = {key(source) for source in extract_record_entries(own) if key(source) in sources}
    for source, entry in extract_record_entries(own).items():
        if Path(source) not in worker.skipped_sources:
            output_keys.update(map(key, targets(entry)))
    updates, obsolete = {}, set()
    # Legacy records can overlap in chains. Transfer every affected claim rather
    # than leaving a second old owner pointing at a removed output.
    with OwnershipIndex(worker.record_path.parent).open() as ownership:
        records = {}
        while True:
            claims = ownership.matches(sources | output_keys, exclude=worker.uuid)
            records.update(ownership.records(claims))
            if any(record.get('source') == 'ani-rss' and record.get('trackingStatus', 'active') == 'active'
                   for record in records.values()):
                raise ValueError('追番中的 ANI-RSS 文件不能转为正式整理记录，请先结束追番')
            before = (len(sources), len(output_keys))
            for uid, record in records.items():
                entries = extract_record_entries(record)
                if any(key(source) in output_keys for source in entries):
                    raise ValueError('目标路径是其他记录的原文件，请调整目标路径')
                removed = {s for s, entry in entries.items()
                           if key(s) in sources or output_keys.intersection(map(key, targets(entry)))}
                if not removed:
                    continue
                updated = copy.deepcopy(record) if isinstance(record.get('entries'), dict) else {}
                updated['entries'] = {s: entry for s, entry in entries.items() if s not in removed}
                if 'episode_bindings' in updated:
                    updated['episode_bindings'] = [b for b in updated['episode_bindings'] if b.get('source') not in removed]
                updates[worker.record_path.parent / f'{uid}.json'] = updated
                replaced_sources.update(key(s) for s in removed)
                sources.update(key(s) for s in removed)
                removed_outputs = {Path(p) for s in removed for p in targets(entries[s])}
                obsolete.update(removed_outputs)
                output_keys.update(map(key, removed_outputs))
            if before == (len(sources), len(output_keys)):
                break
    return {'updates': updates, 'obsolete': obsolete, 'destinations': destinations,
            'replaced_sources': replaced_sources}


def execute(worker, change, run, commit=None):
    """Stage old outputs beside themselves, restoring them on a failed replacement."""
    own = worker._load_record(worker.record_path)
    output_keys = {key(p) for p in change['destinations']}
    old_outputs = {Path(p) for entry in extract_record_entries(own).values() for p in targets(entry)}
    retained = {Path(p) for s, entry in extract_record_entries(own).items()
                if Path(s) in worker.skipped_sources and not output_keys.intersection(map(key, targets(entry)))
                for p in targets(entry)}
    # Taking over an unchanged hardlink/symlink only changes its record owner.
    for source, target in worker.R.items():
        if worker._is_reusable_existing_target(source, target):
            if (target.is_symlink() and target.resolve() in old_outputs | change['obsolete']
                    and target.resolve() not in change['destinations']):
                continue  # Rebuild links whose old mirror is being retired.
            retained.add(target)
            mirror = worker._build_mirror_target_path(source, target)
            if (target.is_symlink() and mirror in change['destinations'] and mirror.exists()
                    and os.path.samefile(source, mirror)):
                retained.add(mirror)
    obsolete = (old_outputs | change['obsolete']) - retained
    inputs = {key(p) for p in worker.R} | {key(s) for s in extract_record_entries(own)}
    if any(key(p) in inputs for p in obsolete):
        raise ValueError('源文件属于将被替换的旧输出，请先调整方案')
    if any(not p.is_absolute() for p in obsolete):
        raise ValueError('旧记录包含相对路径，请先核对文件归属')
    snapshots = {p: p.read_bytes() if p.exists() else None
                 for p in [worker.record_path, *change['updates']]}
    staged, created = [], []
    moved_sources = []
    try:
        from .task_deletion import check_delete_access
        existing = [p for p in obsolete if p.is_file() or p.is_symlink()]
        check_delete_access(existing)
        for path in sorted(existing, key=str):
            backup = path.with_name(f'.bgm-replace-{uuid.uuid4().hex}.tmp')
            path.replace(backup)
            staged.append((path, backup))
        # Preflight already rejected unrelated existing destinations.
        created = [p for p in change['destinations'] if not os.path.lexists(p)]
        if worker.mode == '剪切':
            moved_sources = list(worker.R.items())
        result = run()
        if isinstance(result, str):
            raise ValueError(result)
        for path, record in change['updates'].items():
            atomic_write(path, record)
        if commit:
            commit(worker._load_record(worker.record_path))
    except Exception as error:
        failures = []
        for source, target in moved_sources:
            if not source.exists() and target.exists():
                try:
                    import shutil
                    shutil.move(target, source)
                except OSError as exc:
                    failures.append(str(exc))
        for path in created:
            try:
                path.unlink(missing_ok=True)
            except OSError as exc:
                failures.append(str(exc))
        for path, backup in reversed(staged):
            try:
                backup.replace(path)
            except OSError as exc:
                failures.append(str(exc))
        for path, raw in snapshots.items():
            try:
                if raw is None:
                    path.unlink(missing_ok=True)
                else:
                    temp = path.with_name(f'.{path.name}.{uuid.uuid4().hex}.restore')
                    try:
                        temp.write_bytes(raw)
                        temp.replace(path)
                    finally:
                        temp.unlink(missing_ok=True)
            except OSError as exc:
                failures.append(str(exc))
        suffix = '；恢复时遇到问题：' + '；'.join(failures) if failures else '；旧记录和旧输出已保留'
        return '替换未完成：' + str(error) + suffix
    # There is no persistent archive of superseded records or outputs.
    for path, backup in staged:
        try:
            backup.unlink()
        except OSError as error:
            from ..logger import logger
            logger.warning(f'旧输出临时文件清理失败：{backup}: {error}')
    worker._remove_empty_parent_dirs(obsolete)
    return result
