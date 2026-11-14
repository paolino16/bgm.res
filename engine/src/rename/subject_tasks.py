"""Persist Bangumi subjects as independent tasks after a reviewed mixed pack."""
import copy
import json
import os
import uuid
from datetime import datetime, timezone
from pathlib import Path

from .plan_resolution import task_context
from .source_scan import restrict_manifest
from .task_schema import atomic_write

MOVIE_PLATFORMS = {'剧场版', 'MOVIE', '电影'}


def subject_task_uuid(parent_uuid, subject_id):
    return str(uuid.uuid5(uuid.NAMESPACE_URL, f'bangumi-subject-task:{parent_uuid}:{subject_id}'))


def _target(entry):
    return Path(entry if isinstance(entry, str) else entry['target'])


def _source_path(parent_path, bindings):
    parent = Path(parent_path)
    candidates = [str(Path(b['source'])) for b in bindings
                  if Path(b['source']).drive.casefold() == parent.drive.casefold()
                  and (Path(b['source']) == parent or Path(b['source']).is_relative_to(parent))]
    if not candidates:
        return str(parent)
    if len(candidates) == 1:
        return candidates[0]
    common = Path(os.path.commonpath(candidates))
    return str(common.parent if common.suffix else common)


def split_completed_native_task(task_path, record_path, context, *, task=None, record=None,
                                dry_run=False, extra_changes=None):
    """Split a just-completed reviewed plan; media paths are already independent."""
    task_path, record_path = Path(task_path), Path(record_path)
    task = copy.deepcopy(task) if task is not None else json.loads(task_path.read_bytes())
    record = copy.deepcopy(record) if record is not None else json.loads(record_path.read_bytes())
    subject_ids = sorted({str(b['subject_id']) for b in task.get('episode_bindings', [])
                          if b.get('category') != 'skipped'})
    sole_child = subject_task_uuid(task['uuid'], subject_ids[0]) if len(subject_ids) == 1 else None
    reuse_single = sole_child and any((parent / f'{sole_child}.json').exists()
                                     for parent in (task_path.parent, record_path.parent))
    if task.get('layout') != 'bangumi' or not subject_ids or (len(subject_ids) == 1 and not reuse_single):
        if context.get('platform'):
            task['platform'] = context['platform']
        task['subject_ids'] = subject_ids or [str(task.get('subject_id'))]
        if not dry_run:
            _commit_split(task_path, {task_path: task, record_path: record, **(extra_changes or {})})
        return [task['uuid']]

    primary = str(task['subject_id'])
    definitions = {primary: {
        'name': context.get('name') or task['name'],
        'work_path': context['work_path'],
        'platform': context.get('platform') or ('剧场版' if task.get('is_movie') else 'TV'),
        'first_air_date': context.get('first_air_date') or task.get('year') or '',
        'relations': task.get('relations', []),
    }}
    definitions.update({str(key): value for key, value in context.get('subjects', {}).items()})
    missing = set(subject_ids) - set(definitions)
    if missing:
        raise ValueError(f'缺少条目拆分信息：{sorted(missing)}')
    roots = {sid: Path(definitions[sid]['work_path']) for sid in subject_ids}
    entries = {sid: {} for sid in subject_ids}
    for source, entry in record.get('entries', {}).items():
        target = _target(entry)
        matches = [sid for sid, root in roots.items() if target.is_relative_to(root)]
        if len(matches) != 1:
            raise ValueError(f'输出不能唯一归属条目：{source} -> {target}')
        entries[matches[0]][source] = copy.deepcopy(entry)

    payloads = {}
    for sid in subject_ids:
        definition = definitions[sid]
        bindings = [copy.deepcopy(b) for b in task['episode_bindings'] if str(b['subject_id']) == sid]
        derived = subject_task_uuid(task['uuid'], sid)
        derived_path = task_path.parent / f'{derived}.json'
        derived_record = record_path.parent / f'{derived}.json'
        # Reuse the original child even when it is now selected as the primary.
        uid = derived if derived_path.exists() or derived_record.exists() else (
            task['uuid'] if sid == primary else derived)
        child_path = task_path.parent / f'{uid}.json'
        child_record_path = record_path.parent / f'{uid}.json'
        previous_task, previous_record = {}, {}
        if uid != task['uuid'] and (child_path.exists() or child_record_path.exists()):
            previous_task = json.loads(child_path.read_bytes()) if child_path.exists() else {}
            previous_record = json.loads(child_record_path.read_bytes()) if child_record_path.exists() else {}
            if (previous_task.get('uuid') != uid
                    or (previous_task.get('migration') or {}).get('split_from') != task['uuid']
                    or str(previous_task.get('subject_id')) != sid
                    or str(previous_record.get('subject_id', sid)) != sid):
                raise ValueError(f'条目任务编号已存在且不属于本次拆分：{uid}')
            for folder, states in (('rename_plans', {'pending'}),
                                   ('recognition_reviews', {'active', 'restoring'})):
                path = task_path.parent.parent / folder / f'{uid}.json'
                if path.exists() and json.loads(path.read_bytes()).get('state') in states:
                    raise ValueError(f'子任务 {uid} 有待审核方案，请先处理')
            # Keep files not involved in this execution; the transfer worker has
            # already removed mappings that were reassigned to another owner.
            old_entries = previous_record.get('entries', {})
            entries[sid] = {**old_entries, **entries[sid]}
            merged_bindings = {b['source']: b for b in previous_record.get('episode_bindings', [])}
            merged_bindings.update({b['source']: b for b in bindings})
            bindings = [b for source, b in merged_bindings.items() if source in entries[sid]]
        child = copy.deepcopy(task)
        child.update(uuid=uid, path=_source_path(task['path'], bindings),
                     name=definition['name'], bangumi_name=definition['name'],
                     bgm_id=sid, subject_id=sid, subject_ids=[sid], season_id=None,
                     output_dir=str(roots[sid]), episode_bindings=bindings,
                     is_movie=str(definition.get('platform') or '').upper() in MOVIE_PLATFORMS,
                     platform=definition.get('platform') or '',
                     year=str(definition.get('first_air_date') or '')[:4],
                     relations=definition.get('relations', []), error=None, use_ai=False)
        if 'source_files' in task:
            child['source_files'] = list(dict.fromkeys([*entries[sid], *restrict_manifest(task['source_files'],
                                                      (b['source'] for b in bindings if b.get('category') != 'skipped'))]))
        for field in ('identification', 'file_decisions', 'file_plan_context', 'skipped_files'):
            child.pop(field, None)
        child['migration'] = copy.deepcopy(child.get('migration') or {})
        child['migration']['state'] = 'native'
        if uid != task['uuid']:
            child['migration']['split_from'] = task['uuid']
        child['migration']['recognition_context'] = task_context(child)
        child_record = {'schema_version': 2, 'status': 'completed', 'metadata_source': 'bangumi',
                        'subject_id': sid, 'entries': entries[sid], 'episode_bindings': bindings}
        for field in ('bulk_journal', 'migration_journal', 'replaced_tasks'):
            if record.get(field):
                child_record[field] = record[field]
        payloads[uid] = (child_path, child, child_record_path, child_record)

    changes = {path: value for child_path, child, child_record_path, child_record in payloads.values()
               for path, value in ((child_path, child), (child_record_path, child_record))}
    if task['uuid'] not in payloads:
        # The source remains an entry point, but must not also own child outputs.
        changes.update({task_path: task, record_path: {**record, 'entries': {}, 'episode_bindings': []}})
    changes.update(extra_changes or {})
    if not dry_run:
        _commit_split(task_path, changes)
    return list(payloads)


def _commit_split(task_path, changes):
    stamp = datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ')
    backup = task_path.parent.parent / 'migrations' / 'task-splits' / f'{stamp}-{task_path.stem}-{uuid.uuid4().hex[:8]}'
    before = {p: p.read_bytes() if p.exists() else None for p in changes}
    for path, raw in before.items():
        if raw is not None:
            saved = backup / path.relative_to(task_path.parent.parent)
            saved.parent.mkdir(parents=True, exist_ok=True)
            saved.write_bytes(raw)
    atomic_write(backup / 'manifest.json', {'paths': {str(p.relative_to(task_path.parent.parent)): raw is not None
                                                     for p, raw in before.items()}})
    written = []
    try:
        for path, value in changes.items():
            atomic_write(path, value)
            written.append(path)
    except Exception:
        for path in reversed(written):
            if before[path] is not None:
                temp = path.with_name(f'{path.name}.{uuid.uuid4().hex}.restore')
                try:
                    temp.write_bytes(before[path])
                    from .task_schema import _replace_atomic
                    _replace_atomic(temp, path)
                finally:
                    temp.unlink(missing_ok=True)
            else:
                path.unlink(missing_ok=True)
        raise
