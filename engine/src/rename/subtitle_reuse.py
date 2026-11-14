"""Copy external subtitles between confirmed chapter versions, with explicit collision preview."""
import hashlib
import json
import os
from collections import Counter
from pathlib import Path

from . import subtitle_import as sub, subtitle_manage as manage


def preview(body):
    current = manage.inventory(body['ids'], body.get('videos'))
    allowed = {manage.key(video): video for video in current['videos']}
    selections = []
    for field in ('source_videos', 'target_videos'):
        values = body.get(field)
        if not isinstance(values, list) or not values or any(manage.key(v) not in allowed for v in values):
            raise ValueError('请选择当前作品的来源版本和目标版本')
        selections.append({manage.key(v) for v in values})
    sources, targets = selections
    if sources & targets:
        raise ValueError('来源版本和目标版本不能包含同一视频')
    chapters = body.get('chapters')
    if not isinstance(chapters, list) or not chapters:
        raise ValueError('没有已确认的正片章节，请先核对章节归属')
    memberships = Counter(manage.key(v) for c in chapters for v in set(c.get('videos', [])))
    assets = {}
    for group in current['groups']:
        for file in group['files']:
            assets.setdefault(manage.key(file['video']), []).append({**file, 'suffix': group['suffix']})
    overwrite = body.get('overwrite') is True
    rows, skipped, conflicts = [], [], []
    loaded = manage.records(body['ids'])
    recorded_videos = [sub.library_videos(record) for record in loaded.values()]
    for chapter in chapters:
        label = str(chapter.get('id') or chapter.get('number') or '')
        files = {manage.key(v) for v in chapter.get('videos', [])}
        old, new = files & sources, files & targets
        reason = None
        if len(old) != 1 or len(new) != 1:
            reason = '来源或目标缺集' if not old or not new else '同一章节有多个视频，需核对版本'
        elif any(memberships[v] != 1 for v in old | new):
            reason = '视频对应多个章节，无法直接复用'
        else:
            source, target = next(iter(old)), next(iter(new))
            candidates = assets.get(source, [])
            if not Path(allowed[source]).is_file() or not Path(allowed[target]).is_file():
                reason = '来源或目标视频不可用'
            elif not candidates:
                reason = '来源视频没有外挂字幕'
            else:
                suffixes = {}
                for asset in candidates:
                    suffixes.setdefault(asset['suffix'].casefold(), []).append(asset)
                if any(len(group) > 1 and {Path(a['path']).suffix.lower() for a in group} != {'.idx', '.sub'}
                       for group in suffixes.values()):
                    reason = '来源有同名的多份字幕，请先核对'
                elif any(Path(a['path']).suffix.lower() == '.idx' and not any(
                        manage.key(b['path']) == manage.key(Path(a['path']).with_suffix('.sub')) for b in candidates)
                         for a in candidates):
                    reason = '来源 IDX/SUB 字幕不完整'
                else:
                    planned = []
                    blocked_suffixes = set()
                    task_videos = next(v for v in recorded_videos if allowed[target] in v)
                    for asset in candidates:
                        original, output = sub.import_targets(asset['path'], allowed[target],
                                                              task_videos, asset['suffix'])
                        mirror = sub.subtitle_mirror(allowed[target], original, output)
                        existing = list(dict.fromkeys(str(p) for p in (original, output, *([mirror] if mirror else [])) if os.path.lexists(p)))
                        if any(not Path(p).is_file() for p in existing):
                            reason = '字幕目标不是普通文件，无法覆盖'
                            break
                        if existing:
                            conflicts.append({'chapter': label, 'source': asset['path'], 'target': str(output),
                                              'files': [{'path': p, 'identity': manage.fingerprint(p)} for p in existing]})
                            if not overwrite:
                                blocked_suffixes.add(asset['suffix'].casefold())
                                continue
                        planned.append({'chapter': label, 'source': asset['path'], 'video': allowed[target],
                                        'target': str(output), 'suffix': asset['suffix'],
                                        'identity': asset['identity'], 'overwrite': bool(existing)})
                    if not reason:
                        rows.extend(row for row in planned if row['suffix'].casefold() not in blocked_suffixes)
                        if blocked_suffixes:
                            skipped.append({'chapter': label, 'reason': '同名字幕已跳过，其他字幕继续复制', 'partial': any(row['suffix'].casefold() not in blocked_suffixes for row in planned)})
        if reason:
            skipped.append({'chapter': label, 'reason': reason})
    result = {'rows': rows, 'skipped': skipped, 'conflicts': conflicts, 'overwrite': overwrite, 'chapters': len(chapters),
              'matched': len({row['chapter'] for row in rows})}
    result['token'] = hashlib.sha256(json.dumps(result, sort_keys=True, ensure_ascii=False).encode()).hexdigest()
    return result


def execute(body):
    plan = preview(body)
    if not body.get('token') or body['token'] != plan['token']:
        raise ValueError('字幕或目标文件已变化，请重新预览')
    if not plan['rows']:
        return {'count': 0, 'skipped': sum(not row.get('partial') for row in plan['skipped'])}
    result = manage.execute({**body, 'mode': 'add', 'rows': plan['rows'], 'no_replace': not plan['overwrite']})
    return {**result, 'skipped': sum(not row.get('partial') for row in plan['skipped'])}
