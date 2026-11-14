"""Headless desktop API. All writes share the existing rename execution lock."""
import asyncio
import copy
import json
import secrets
import threading
import uuid
from contextlib import contextmanager
from pathlib import Path

from fastapi import HTTPException, Request
from .utils.path import DATA_PATH, TASK_PATH
from .rename.task_schema import atomic_write

_local = threading.local()


def preview_only():
    return getattr(_local, 'preview', False)


@contextmanager
def reviewing():
    before = preview_only()
    _local.preview = True
    try:
        yield
    finally:
        _local.preview = before


def task_path(task_id):
    import re
    if not re.fullmatch(r'[\w-]+', str(task_id)):
        raise ValueError('无效任务编号')
    return TASK_PATH / f'{task_id}.json'


TASK_SUMMARY_FIELDS = frozenset({
    'uuid', 'name', 'path', 'download_title', 'bgm_id', 'subject_id', 'subject_ids', 'layout',
    'review_state', 'error', 'subtitle_group', 'tmdb_id', 'year', 'season_id', 'source', 'tracking_status',
    'is_anime', 'is_movie', 'use_ai', 'skip_search', 'bangumi_candidates',
    'selected_subjects', 'recall_warnings', 'schema_version',
})


def read_task(task_id, summary=False):
    from .rename.task_schema import normalize_task
    from .rename.title_evidence import clean_evidence
    raw = json.loads(task_path(task_id).read_text(encoding='utf-8'))
    if summary:
        source_files = raw.get('source_files')
        raw = {key: value for key, value in raw.items() if key in TASK_SUMMARY_FIELDS}
    task = normalize_task(raw)
    if summary:
        task = {key: value for key, value in task.items() if key in TASK_SUMMARY_FIELDS}
        if isinstance(source_files, list) and source_files:
            task['source_file_count'] = len(source_files)
    candidates = []
    for candidate in task.get('bangumi_candidates') or []:
        if isinstance(candidate, dict) and candidate.get('recall_evidence'):
            before = candidate['recall_evidence']
            candidate['recall_evidence'] = clean_evidence(before)
            if any(e.get('source') == 'tenrai' for e in before if isinstance(e, dict)) and not any(e.get('source') == 'tenrai' for e in candidate['recall_evidence']):
                continue
        candidates.append(candidate)
    if 'bangumi_candidates' in task:
        task['bangumi_candidates'] = candidates
    return task


def recognize(body):
    from .rename.process import Rename
    from .rename.task_submission import ExistingTasks
    from .config.config_manager import cm
    task_id = body.get('id')
    task = read_task(task_id) if task_id else {}
    files = task.get('source_files')
    download_title = task.get('download_title')
    torrent = body.get('torrent')
    if torrent:
        import os
        import re
        from .rename.plan_resolution import load_plan
        from .rename.utils import VIDEO_SUFFIX
        if not re.fullmatch(r'[a-f0-9]{40}|[a-f0-9]{64}', torrent):
            raise ValueError('种子哈希无效')
        download_scope = body.get('download_scope')
        if download_scope and not re.fullmatch(r'[a-f0-9]{64}', download_scope):
            raise ValueError('下载文件清单标识无效')
        identity = 'urn:btih:' + torrent
        if download_scope:
            identity += ':download:' + download_scope
        task_id = str(uuid.uuid5(uuid.NAMESPACE_URL, identity))
        if task_path(task_id).exists():
            task = read_task(task_id)
            plan = load_plan(task_id)
            if plan or not body.get('retry'):
                return {'task_id': task_id, 'error': None if plan else task.get('error') or '未生成识别方案'}
        root = Path(body['path']).resolve(strict=True)
        files = [Path(file).resolve(strict=True) for file in body['files']]
        if not files or any(not p.is_relative_to(root) or not p.is_file() for p in files):
            raise ValueError('种子文件已移动或不在保存目录内')
        videos = [p for p in files if p.suffix.lower() in VIDEO_SUFFIX]
        if not videos:
            raise ValueError('勾选的文件中没有支持的视频')
        path = videos[0] if len(videos) == 1 else Path(os.path.commonpath(videos))
        task['path'] = str(path)
        if path == root:
            download_title = body.get('title') or task.get('download_title')

    # Older failed downloads stored the raw torrent label in the manual name field.
    name = task.get('name')
    if name and task.get('error') and files and not (task.get('skip_search') or task.get('bgm_id') or task.get('tmdb_id')):
        if not download_title:
            from .rename.release_group import strip_release_groups
            if strip_release_groups(name) != name and any(
                Path(file).stem.startswith((name + '[', name + ' ')) for file in files
            ):
                download_title = name
        if name == download_title:
            task.pop('name')

    allowed = {'name', 'year', 'season_id', 'subtitle_group', 'bgm_id', 'tmdb_id',
               'is_anime', 'is_movie', 'use_ai', 'skip_search', 'subject_ids'}
    task.update({k: v for k, v in body.get('changes', {}).items() if k in allowed})
    from .rename.subject_selection import subject_ids
    selected = subject_ids(task['subject_ids']) if 'subject_ids' in task else []
    if selected:
        task['bgm_id'] = selected[0]
    if len(selected) > 1 and (task.get('tmdb_id') or task.get('skip_search') or task.get('layout') == 'legacy'):
        raise ValueError('多归属需要使用 Bangumi 条目目录；旧目录请先迁移，关闭仅使用给定信息并清空 TMDB ID')
    path = Path(task.get('path') or body.get('path') or '').expanduser()
    if not path.exists():
        raise ValueError('源路径不存在')
    if not task_id and not str(body.get('path') or '').strip():
        raise ValueError('请选择源路径')
    from .rename.source_scan import restrict_manifest, scan_scope
    if files is not None:
        if path.is_file():
            files = restrict_manifest(files, [path])
        elif (task.get('migration') or {}).get('split_from') and task.get('episode_bindings'):
            files = restrict_manifest(files, (binding['source'] for binding in task['episode_bindings']
                                              if binding.get('category') != 'skipped'))
    from .rename import review_rollback
    if body.get('id'):
        review_rollback.begin(task_id)
    old_ai = cm.get_config('ai_enabled')
    if task.get('use_ai') is False or len(selected) > 1:
        cm.set_config('ai_enabled', False)
    try:
        from .rename.metadata_http import recognition_budget
        from .rename.recognition_progress import progress_scope
        with reviewing(), scan_scope(files), recognition_budget(), progress_scope(body.get('_progress')):
            worker = Rename()
            worker.selected_subject_ids = selected
            worker.download_title = download_title
            result = worker.process(path, task.get('is_anime', True), task.get('is_movie'), task_id,
                task.get('name'), task.get('season_id'), task.get('subtitle_group'), task.get('year'),
                task.get('tmdb_id'), task.get('bgm_id'), bool(task.get('skip_search')))
    finally:
        try:
            if body.get('id'):
                review_rollback.seal(task_id)
        finally:
            if cm.get_config('ai_enabled') != old_ai:
                cm.set_config('ai_enabled', old_ai)
    if torrent:
        plan = load_plan(task_id)
        return {'task_id': task_id, 'error': None if plan else str(result or '未生成识别方案')}
    if isinstance(result, ExistingTasks):
        return {'message': result.message, 'reused': True}
    return {'message': result if isinstance(result, str) else '识别完成，请审核文件方案'}


def perform(action, body):
    from .rename import plan_resolution as plans
    from .config.config_manager import cm, CONFIG_DEFAULT
    if action == 'recognize-torrent':
        if not body.get('torrent') or not isinstance(body.get('files'), list) or not body['files']:
            raise ValueError('缺少种子哈希或下载文件清单')
        return recognize(body)
    if action in {'recognize', 'retry'}:
        return recognize(body)
    if action == 'cancel-review':
        from .rename.review_rollback import cancel
        return cancel(body['id'], body.get('revision'))
    if action == 'save-task':
        task = read_task(body['id'])
        allowed = {'name', 'year', 'season_id', 'subtitle_group', 'bgm_id', 'tmdb_id',
                   'is_anime', 'is_movie', 'use_ai', 'skip_search', 'subject_ids'}
        task.update({k: v for k, v in body.get('changes', {}).items() if k in allowed})
        if 'subject_ids' in task:
            from .rename.subject_selection import subject_ids
            task['subject_ids'] = subject_ids(task['subject_ids'])
            task['bgm_id'] = task['subject_ids'][0] if task['subject_ids'] else ''
        from .rename.review_rollback import finish
        atomic_write(task_path(body['id']), task)
        finish(body['id'], 'superseded')
        plans.invalidate_plan(body['id'])
        return {'message': '识别信息已保存，原文件保持原样'}
    if action == 'plan':
        return {**plans.desktop_review_plan(body['id']), 'ai_default_model': cm.get_config('plan_ai_model')}
    if action == 'delete-task-preview':
        from .rename.task_deletion import preview
        return preview(body['id'], body.get('delete_outputs') is True, body.get('delete_sources') is True)
    if action == 'delete-task':
        from .rename.task_deletion import execute
        return execute(body['id'], body['token'], body.get('delete_outputs') is True, body.get('delete_sources') is True)
    if action == 'deepseek-plan':
        from .ai.bangumi_deepseek import review_plan
        return review_plan(body['id'], body['revision'], body['rows'], body.get('scope', 'unresolved'),
                           progress=body.get('_progress'), model=body.get('model'),
                           cancel_control=body.get('_cancel_control'))
    if action == 'deepseek-history':
        files = sorted((DATA_PATH / 'ai_analysis' / 'native-deepseek').glob('*/*.json'),
                       key=lambda file: file.stat().st_mtime, reverse=True)[:20]
        return [json.loads(file.read_text(encoding='utf-8')) for file in files]
    if action == 'check':
        checked = plans.check_saved_plan(body['id'], body['revision'], body['rows'], collect_errors=True,
                                         subtitle_group=body.get('subtitle_group'), persist=body.get('save_draft') is True or not body.get('preview_only', False))
        return {key: checked[key] for key in ('issues', 'token', 'preview', 'row_errors')}
    if action == 'execute':
        from .rename.review_rollback import finish, seal
        try:
            changed_tasks = [body['id']]
            result = plans.execute_saved_plan(body['id'], body['revision'], body['rows'], body['token'],
                                              changed_tasks=changed_tasks)
            if result:
                raise ValueError(result)
            finish(body['id'])
            record_file = DATA_PATH / 'record' / (body['id'] + '.json')
            record = json.loads(record_file.read_text(encoding='utf-8')) if record_file.exists() else {}
            replaced_tasks = record.get('replaced_tasks', [])
            return {'message': '整理完成，媒体库已更新', 'replaced_tasks': replaced_tasks,
                    'changed_tasks': list(dict.fromkeys([*changed_tasks, *replaced_tasks]))}
        finally:
            seal(body['id'])
    if action == 'add-subject':
        plans.add_plan_subject(body['id'], body['revision'], body['subject_id'])
        return plans.desktop_review_plan(body['id'])
    if action == 'layout':
        from .rename.layout_migration import prepare_layout_migration
        prepare_layout_migration(body['id'])
        return plans.desktop_review_plan(body['id'])
    if action in ('subtitle-reuse-preview', 'subtitle-reuse-execute'):
        from .rename import subtitle_reuse
        return subtitle_reuse.preview(body) if action.endswith('preview') else subtitle_reuse.execute(body)
    if action == 'subtitle-versions':
        from .rename.subtitle_manage import inventory, pending_cleanup
        return {**inventory(body['ids'], body.get('videos')), 'pending': bool(pending_cleanup())}
    if action == 'subtitle-manage':
        from .rename.subtitle_manage import execute
        return execute(body)
    if action == 'subtitle-recover':
        from .rename.subtitle_manage import recover
        return recover()
    if action == 'subtitle-preview':
        from .rename.subtitle_import import preview_records, import_targets, subtitle_target
        from .utils.utils import get_record
        ids = body.get('ids') if 'ids' in body else [body.get('id')]
        if not isinstance(ids, list) or not ids or len(ids) > 200:
            raise ValueError('请选择有效的整理记录')
        for identifier in ids:
            task_path(identifier)
        videos, rows = preview_records([get_record(identifier) for identifier in dict.fromkeys(ids)],
                                      body.get('folder'), body.get('offset', 0), files=body.get('files'),
                                      chapters=body.get('chapters'))
        validated = set()
        for row in rows:
            targets = []
            for video in row.get('videos', [row['video']] if row.get('video') else []):
                if video not in validated:
                    import_targets(Path(row['source']), video, videos, row.get('suffix'))
                    validated.add(video)
                output = subtitle_target(Path(row['source']), video, row.get('suffix'))
                targets.append({'video': video, 'target': str(output),
                                'existing': output.exists() or output.is_symlink()})
            if targets:
                row['targets'] = targets
                if len(targets) == 1:
                    row['target'], row['existing'] = targets[0]['target'], targets[0]['existing']
        return {'videos': list(videos), 'rows': rows}
    if action == 'subtitle-execute':
        from .rename.subtitle_import import execute_import
        count = execute_import(body['id'], body['rows'])
        from .rename.review_rollback import finish
        finish(body['id'], 'superseded')
        return {'message': f'已导入 {count} 个字幕',
                'videos': list(dict.fromkeys(row['video'] for row in body['rows'] if row.get('video')))}
    if action == 'config':
        config = copy.deepcopy(cm.config)
        config['deepseek_key_configured'] = bool(config.get('deepseek_api_key'))
        config['deepseek_api_key'] = ''
        config['bigmodel_key_configured'] = bool(config.get('bigmodel_api_key'))
        config['bigmodel_api_key'] = ''
        return config
    if action == 'save-config':
        changes = body.get('changes', {})
        if any(k not in CONFIG_DEFAULT for k in changes):
            raise ValueError('不支持的配置项')
        if changes.get('mode', cm.get_config('mode')) not in {'链接', '复制', '剪切'}:
            raise ValueError('整理模式无效')
        if 'deepseek_api_key' in changes and not isinstance(changes['deepseek_api_key'], str):
            raise ValueError('DeepSeek API Key 必须为文本')
        if 'bigmodel_api_key' in changes and not isinstance(changes['bigmodel_api_key'], str):
            raise ValueError('智谱 API Key 必须为文本')
        if 'plan_ai_model' in changes:
            from .ai.bangumi_deepseek import PROFILES
            if changes['plan_ai_model'] not in PROFILES:
                raise ValueError('不支持的方案辅助模型')
        for key, value in changes.items():
            if key not in {'file_picker_history', 'file_picker_last_dir'}:
                cm.set_config(key, value)
        return {'message': '整理设置已保存'}
    raise ValueError('不支持的操作')


def register(app, lifecycle=None):
    import threading
    from .ai.bangumi_deepseek import AIReviewCancelled
    token = secrets.token_urlsafe(32)
    atomic_write(DATA_PATH / 'desktop-api.json', {'token': token})
    jobs, controls = {}, {}

    def authorize(request):
        if not secrets.compare_digest(request.headers.get('x-bgm-token', ''), token):
            raise HTTPException(403, '无效的桌面访问令牌')

    @app.get('/integration/v1/tasks')
    async def tasks(request: Request, summary: bool = False, task_ids: str = ''):
        authorize(request)
        try:
            selected = [task_path(task_id) for task_id in dict.fromkeys(task_ids.split(','))] if task_ids else None
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc

        def snapshot():
            result, errors = [], []
            files = []
            for file in TASK_PATH.glob('*.json') if selected is None else selected:
                try:
                    files.append((file.stat().st_mtime_ns, file))
                except FileNotFoundError:
                    continue
            for _, file in sorted(files, key=lambda item: item[0], reverse=True):
                try:
                    task = read_task(file.stem, summary=summary)
                    plan_file = DATA_PATH / 'rename_plans' / file.name
                    state = None
                    if plan_file.exists():
                        try:
                            state = json.loads(plan_file.read_text(encoding='utf-8')).get('state')
                        except (OSError, ValueError):
                            pass
                    from .rename.review_rollback import available, blocked
                    task['can_cancel_review'] = available(file.stem)
                    task['rollback_blocked'] = blocked(file.stem)
                    task['plan_state'] = state
                    result.append(task)
                except FileNotFoundError:
                    continue
                except (OSError, ValueError) as exc:
                    errors.append({'file': file.name, 'error': str(exc)})
            return {'tasks': result, 'errors': errors, 'partial': selected is not None}
        snapshot_jobs = [{key: job.get(key) for key in ('id', 'action', 'task_id', 'state', 'error', 'progress')} for job in jobs.values()]
        result = await asyncio.to_thread(snapshot)
        result['jobs'] = snapshot_jobs
        return result

    @app.get('/integration/v1/jobs/{job_id}')
    async def job(request: Request, job_id: str):
        authorize(request)
        if job_id not in jobs:
            raise HTTPException(404, '任务状态已失效，请刷新记录')
        return jobs[job_id]

    @app.post('/integration/v1/jobs/{job_id}/cancel')
    async def cancel_job(request: Request, job_id: str):
        authorize(request)
        job = jobs.get(job_id)
        if not job:
            raise HTTPException(404, '任务状态已失效，请刷新记录')
        if job['action'] != 'deepseek-plan':
            raise HTTPException(400, '当前任务不支持手动取消')
        if job['state'] in {'completed', 'failed', 'cancelled'}:
            return job
        control = controls.get(job_id)
        job.update(state='cancelling', progress='正在取消 AI 检测')
        if control:
            control['event'].set()
            abort = control.get('abort')
            if abort:
                try:
                    await asyncio.to_thread(abort)
                except Exception:
                    # The request may already be unwinding; the cancellation
                    # flag still prevents any late result from being applied.
                    pass
        return job

    @app.post('/integration/v1/action/{action}')
    async def action(request: Request, action: str):
        authorize(request)
        if lifecycle and lifecycle.draining:
            raise HTTPException(503, '整理后台正在更新，请稍后重试')
        body = await request.json()
        if not isinstance(body, dict):
            raise HTTPException(400, '参数无效')
        if len([j for j in jobs.values() if j['state'] in {'queued', 'running'}]) >= 30:
            raise HTTPException(429, '队列已满，请等待现有任务完成')
        identifier = uuid.uuid4().hex
        job = {'id': identifier, 'action': action, 'task_id': body.get('id'), 'state': 'queued'}
        control = {'event': threading.Event()}
        jobs[identifier] = job
        controls[identifier] = control

        async def work():
            from .rename.runner import run_serialized
            try:
                def execute():
                    if control['event'].is_set():
                        raise AIReviewCancelled('AI 检测已取消，原方案保留')
                    job['state'] = 'running'
                    def update_progress(stage, timings):
                        job.update(progress=stage, timings=timings)
                    return perform(action, {**body, '_progress': update_progress,
                                            '_cancel_control': control})
                job['result'] = await run_serialized(execute)
                if control['event'].is_set():
                    raise AIReviewCancelled('AI 检测已取消，原方案保留')
                job['state'] = 'completed'
            except AIReviewCancelled as exc:
                job.update(state='cancelled', error=str(exc))
            except Exception as exc:
                job.update(state='failed', error=str(exc))
            finally:
                controls.pop(identifier, None)
                finished = [key for key, value in jobs.items() if value['state'] in {'completed', 'failed', 'cancelled'}]
                for key in finished[:-200]:
                    jobs.pop(key, None)
        # Keep a reference independent of browser/client lifetime.
        task = asyncio.create_task(work())
        running.add(task)
        task.add_done_callback(running.discard)
        return {'job_id': identifier}
    running = set()
    if lifecycle:
        lifecycle.jobs = jobs

        @app.post('/integration/v1/control/attach')
        async def attach(request: Request):
            authorize(request)
            body = await request.json()
            pid = body.get('pid') if isinstance(body, dict) else None
            if not isinstance(pid, int) or isinstance(pid, bool) or pid <= 0:
                raise HTTPException(400, '无效的桌面进程')
            lifecycle.owners.add(pid)
            return {'attached': True}

        @app.post('/integration/v1/control/shutdown')
        async def shutdown(request: Request):
            authorize(request)
            lifecycle.draining = True
            return {'draining': True, 'active_jobs': lifecycle.active_jobs()}
