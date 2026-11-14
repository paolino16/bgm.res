'use strict';

const {createHash} = require('node:crypto');
const mount = '/pikpak';
const taskRoute = '/api/task/offline_download';
const tool = 'PikPak';
const states = {pending:0, succeeded:2, canceled:4, failed:7};

function taskError(value) {
  return String(value || '').replace(/magnet:\?\S+|https?:\/\/\S+|Bearer\s+\S+/gi,'[已省略]')
    .replace(/[\x00-\x1f\x7f]/g,' ').trim().slice(0,240);
}

class OpenListPikPak {
  constructor(openList) {
    this.openList = openList;
    this.fetch = (...args) => openList.fetch(...args);
  }

  async ensure(expectedStorageId) {
    const storage = await this.openList.storage(mount);
    if (storage?.driver !== tool || storage.status !== 'work' || storage.disabled || !storage.id)
      throw Error('请在 OpenList 后台配置可用的 /pikpak 挂载');
    if (expectedStorageId != null && storage.id !== expectedStorageId)
      throw Error('OpenList 的 /pikpak 挂载已更换，请核对原任务的云文件');
    if (!storage.web_proxy || JSON.parse(storage.addition || '{}').disable_media_link !== true)
      throw Error('请在 /pikpak 挂载中开启 Web 代理并禁用媒体链接');
    return storage;
  }

  async check() {
    const storage = await this.ensure();
    const tools = await this.openList.request('/api/public/offline_download_tools?path='+mount);
    if (!Array.isArray(tools) || !tools.includes(tool))
      throw Error('此 OpenList 版本未提供 /pikpak 离线下载工具');
    return storage.id;
  }

  async submit(row) {
    const result = await this.openList.admin('/api/fs/add_offline_download',{
      urls:[row.magnet], path:this.resultPath(row), tool, delete_policy:'delete_never'
    });
    if (result?.tasks?.length !== 1 || !result.tasks[0]?.id)
      throw Error('OpenList 暂未确认提交结果');
    return result.tasks[0].id;
  }

  resultPath(row) {
    return mount+'/bgm-res-'+row.hash;
  }

  async tasks() {
    const active = await this.openList.admin(taskRoute+'/undone');
    const done = await this.openList.admin(taskRoute+'/done');
    if (!Array.isArray(active) || !Array.isArray(done))
      throw Error('OpenList 未返回有效的离线任务列表');
    return [...new Map([...active,...done].map(task => [task.id,task])).values()];
  }

  findTask(row, tasks) {
    if (row.openListTaskId) return tasks.find(task => task.id === row.openListTaskId);
    const matching = tasks.filter(task => task.id && task.name ===
      ('download '+row.magnet+' to ('+this.resultPath(row)+')'));
    return matching.length === 1 ? matching[0] : undefined;
  }

  async retry(row) {
    await this.ensure(row.openListStorageId);
    await this.openList.admin(taskRoute+'/retry?'+new URLSearchParams({tid:row.openListTaskId}),{});
  }

  async files(row, safeRelative) {
    const files = [];
    const names = new Set();
    const pending = [[]];
    while (pending.length) {
      const parent = pending.pop();
      if (parent.length > 64) throw Error('PikPak 云目录层级过深');
      const directory = [this.resultPath(row),...parent].join('/');
      for (let page = 1; ; page++) {
        const result = await this.openList.admin('/api/fs/list',{
          path:directory, page, per_page:200, refresh:page === 1
        });
        const entries = result?.content ?? [];
        if (!Array.isArray(entries) || !Number.isSafeInteger(result?.total) || result.total < 0)
          throw Error('OpenList 未返回有效的 PikPak 文件列表');
        for (const entry of entries) {
          if (typeof entry?.name !== 'string' || safeRelative(entry.name).length !== 1)
            throw Error('PikPak 返回了无效的云文件名');
          const parts = [...parent,entry.name];
          const relative = parts.join('/');
          const key = relative.toLowerCase();
          if (names.has(key)) throw Error('PikPak 云文件路径重复：'+relative);
          names.add(key);
          if (entry.is_dir === true) pending.push(parts);
          else {
            const size = entry.size;
            if (entry.is_dir !== false || !Number.isSafeInteger(size) || size < 0)
              throw Error('PikPak 返回了无效的文件大小');
            const id = createHash('sha256').update(relative).digest('hex');
            files.push({id, path:relative, size, sha1:''});
          }
        }
        if (!entries.length || page*200 >= result.total) break;
      }
    }
    if (!files.length) throw Error('PikPak 云端结果没有文件，请在 OpenList 检查离线目录');
    return files;
  }

  downloadURL(cloudPath,file,directories) {
    return this.openList.downloadURL(cloudPath,file,directories,mount);
  }
}

module.exports = {OpenListPikPak, states, taskError};
