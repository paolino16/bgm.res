'use strict';

const {icon} = require('./desktop-chrome.cjs');
const errorMessage = error => error.message.replace(/^Error invoking remote method '[^']+': Error: /, '');

function fileSize(size) {
  const unit = size >= 2**30 ? 'GiB' : size >= 2**20 ? 'MiB' : size >= 1024 ? 'KiB' : 'B';
  const scale = {GiB:2**30, MiB:2**20, KiB:1024, B:1}[unit];
  return (size / scale).toFixed(scale === 1 ? 0 : 1) + ' ' + unit;
}

function fileTree({node, files, initial, changed}) {
  const root = {children:new Map(), files:[]};
  const selected = new Set(initial ?? files.map(file => file.id));
  const boxes = [];
  for (const file of files) {
    const names = file.path.split(/[\\/]/);
    let folder = root;
    for (const name of names.slice(0, -1)) {
      if (!folder.children.has(name)) folder.children.set(name, {children:new Map(), files:[]});
      folder = folder.children.get(name);
    }
    folder.files.push({...file, name:names.at(-1)});
  }

  function update() {
    for (const {box, ids} of boxes) {
      const count = ids.filter(id => selected.has(id)).length;
      box.checked = count === ids.length;
      box.indeterminate = count > 0 && count < ids.length;
    }
    changed(files.filter(file => selected.has(file.id)));
  }

  function checkbox(label, ids) {
    const box = node('input');
    box.type = 'checkbox';
    box.setAttribute('aria-label', label);
    box.onchange = () => {
      for (const id of ids) {
        if (box.checked) selected.add(id);
        else selected.delete(id);
      }
      update();
    };
    boxes.push({box, ids});
    return box;
  }

  function render(folder) {
    const list = node('ul', 'drive-file-tree');
    const ids = [];
    for (const [name, child] of folder.children) {
      const branch = render(child);
      const item = node('li');
      const details = node('details');
      const summary = node('summary');
      const box = checkbox('选择文件夹 ' + name, branch.ids);
      box.onclick = event => event.stopPropagation();
      const arrow = icon(document, 'down');
      arrow.classList.add('drive-folder-arrow');
      summary.append(arrow, box, icon(document, 'folder'), node('span', '', name));
      details.append(summary, branch.list);
      item.append(details);
      list.append(item);
      ids.push(...branch.ids);
    }
    for (const file of folder.files) {
      const item = node('li');
      const label = node('label', 'drive-file-row');
      label.append(checkbox(file.path, [file.id]), node('span', '', file.name), node('span', 'torrent-file-size', fileSize(file.size)));
      item.append(label);
      list.append(item);
      ids.push(file.id);
    }
    return {list, ids};
  }

  const {list} = render(root);
  return {
    list, update,
    toggle(all) {
      selected.clear();
      if (all) for (const file of files) selected.add(file.id);
      update();
    }
  };
}

function createDrive115UI({ipc, node, button, notice, openSettings}) {
  function control(label, action, primary = false) {
    const item = button(label, action, primary ? 'button primary' : 'button quiet small');
    item.type = 'button';
    return item;
  }

  function open(host, {row, hash, conflict = false, provider = '115'}) {
    const pikpak = provider === 'pikpak';
    const label = pikpak ? 'PikPak' : '115';
    const channel = pikpak ? 'pikpak' : 'drive115';
    const dialog = node('dialog', 'settings-card torrent-preview drive-dialog');
    dialog.setAttribute('aria-label', label+' 下载');
    const heading = node('div', 'drive-toolbar');
    const title = node('h3', '', label+' 下载');
    const close = control('关闭', () => dialog.close());
    heading.append(title, close);
    const name = node('p', 'drive-resource-name', row?.title);
    const folder = node('label', 'organizer-field');
    const select = node('select');
    folder.append(node('span', '', '保存到'), select);
    const toolbar = node('div', 'drive-toolbar');
    const summary = node('span', 'inline-note');
    summary.setAttribute('role', 'status');
    const selections = node('div', 'resource-actions');
    toolbar.append(summary, selections);
    const content = node('div', 'drive-file-scroll');
    const status = node('p', 'inline-note', '正在读取下载设置…');
    status.setAttribute('role', 'status');
    const actions = node('div', 'organizer-actions');
    const submit = control(hash ? '开始下载' : '提交到 '+label, send, true);
    const rename = node('label', 'drive-conflict-option');
    const renameCheck = node('input');
    renameCheck.type = 'checkbox';
    rename.append(renameCheck, node('span', '', '遇到同名文件时另存为新文件'));
    rename.hidden = !conflict;
    actions.append(rename, submit);
    dialog.append(heading, name, folder, toolbar, content, status, actions);
    dialog.onclose = () => dialog.remove();
    host.append(dialog);
    dialog.showModal();
    let chosen = null;
    let ready = false;
    let sending = false;
    select.onchange = sync;

    function sync() {
      submit.disabled = !ready || sending || !select.value || chosen?.length === 0;
    }

    function showFiles(files, initial) {
      const tree = fileTree({node, files, initial, changed: selected => {
        chosen = selected;
        const total = selected.reduce((sum, file) => sum + file.size, 0);
        summary.textContent = '已选 ' + selected.length + ' 个文件 · ' + fileSize(total);
        sync();
      }});
      selections.append(control('全选文件', () => tree.toggle(true)), control('取消选择', () => tree.toggle(false)));
      content.replaceChildren(tree.list);
      tree.update();
    }

    async function send() {
      if (submit.disabled) return;
      sending = true;
      sync();
      select.disabled = true;
      status.textContent = hash ? '正在加入本地下载队列…' : '正在创建下载任务…';
      try {
        if (hash) await ipc.invoke('drive115:select', {hash, ids:chosen.map(file => file.id), root:select.value, renameConflicts:renameCheck.checked});
        else await ipc.invoke(channel+':add', {row, root:select.value, wanted:chosen?.map(({path,size}) => ({path,size}))});
        if (dialog.open) dialog.close();
        notice(hash ? '已加入本地下载队列' : '已加入 '+label+' 下载任务');
      } catch (error) {
        status.textContent = errorMessage(error);
      } finally {
        sending = false;
        select.disabled = false;
        sync();
      }
    }

    async function load() {
      try {
        const settings = await ipc.invoke((hash ? 'drive115' : channel)+':settings');
        if (!dialog.open) return;
        if (!hash && (!settings.configured || !settings.directories.length)) {
          status.textContent = settings.configured ? '请先添加下载保存目录。' :
            settings.error || '请先导入 115 刷新令牌。';
          if (openSettings && (!pikpak || settings.configured))
            actions.prepend(control('连接设置', () => { dialog.close(); openSettings(); }));
          return;
        }
        const pending = hash ? await ipc.invoke('drive115:selection', {hash}) : null;
        if (!dialog.open) return;
        if (pending) name.textContent = pending.title;
        const options = settings.directories.slice();
        if (pending && !options.some(item => item.path === pending.root)) options.unshift({name:'任务原目录', path:pending.root});
        for (const entry of options) {
          const option = node('option', '', entry.name + ' · ' + entry.path);
          option.value = entry.path;
          select.append(option);
        }
        select.value = pending?.root || settings.defaultPath;
        if (!select.value && options.length) select.selectedIndex = 0;
        if (pending) {
          showFiles(pending.files, pending.ids);
          status.textContent = '';
        } else {
          status.textContent = '正在读取种子文件清单…';
          let preview;
          try { preview = await ipc.invoke('resources:files', {row}); }
          catch { /* The cloud result supplies the authoritative file list. */ }
          if (!dialog.open) return;
          if (preview?.files?.length) {
            showFiles(preview.files.map((file, id) => ({...file, id})));
            status.textContent = label+' 将离线整个种子，云端完成后下载勾选的文件到本地。';
          } else {
            status.textContent = '暂未取得种子清单。云端完成后可在「下载任务」勾选文件。';
          }
        }
        ready = true;
        sync();
      } catch (error) {
        status.textContent = errorMessage(error);
      }
    }

    sync();
    void load();
  }

  async function settings(host, settingsSession) {
    const card = node('section', 'settings-card organizer-form');
    card.append(node('h3', '', '115 下载'));
    const status = node('p', 'inline-note', '正在读取下载设置…');
    status.setAttribute('role', 'status');
    card.append(status);
    host.append(card);
    let data;
    try { data = await ipc.invoke('drive115:settings'); }
    catch (error) { status.textContent = errorMessage(error); return; }
    if (!card.isConnected) return;

    const tokenLabel = node('label', 'organizer-field');
    const token = node('input');
    token.type = 'password';
    token.autocomplete = 'off';
    token.placeholder = data.configured ? '已连接，重新授权时粘贴新令牌' : '粘贴 115 开放平台刷新令牌';
    tokenLabel.append(node('span', '', '115 刷新令牌'), token);
    const tokenChange = settingsSession?.register('drive115-token', async () => {
      await ipc.invoke('drive115:connect', {token:token.value});
      token.value = '';
      token.placeholder = '已连接，重新授权时粘贴新令牌';
      status.textContent = '115 授权已保存';
    });
    token.oninput = () => tokenChange?.setDirty(Boolean(token.value.trim()));
    const auth = node('div', 'drive-settings-actions');
    auth.append(tokenLabel);
    card.insertBefore(auth, status);
    status.textContent = data.configured ? '已连接 115' : '';

    const pikpakCard = node('section','settings-card organizer-form');
    const pikpakStatus = node('p','inline-note','在本机 OpenList 后台添加 /pikpak 挂载，开启 Web 代理并禁用媒体链接。');
    pikpakStatus.setAttribute('role','status');
    const checkPikPak = control('检查 PikPak 挂载',async () => {
      checkPikPak.disabled = true;
      pikpakStatus.textContent = '正在检查本机 OpenList…';
      try {
        const result = await ipc.invoke('pikpak:settings');
        pikpakStatus.textContent = result.configured ? 'PikPak 挂载可用' : result.error;
      } catch (error) {
        pikpakStatus.textContent = errorMessage(error);
      } finally {
        checkPikPak.disabled = false;
      }
    });
    const pikpakHeader = node('div','drive-toolbar');
    pikpakHeader.append(node('h3','','PikPak 下载'),checkPikPak);
    pikpakCard.append(pikpakHeader,pikpakStatus);
    host.append(pikpakCard);

    const section = node('section', 'settings-card organizer-form');
    const header = node('div', 'drive-toolbar');
    const list = node('div', 'drive-directory-list');
    const feedback = node('p', 'inline-note');
    feedback.setAttribute('role', 'status');
    const rows = data.directories.map(item => ({...item}));
    let preferred = rows.find(item => item.path === data.defaultPath);
    const add = control('新增下载目录', () => {
      const item = {name:'', path:''};
      rows.push(item);
      preferred ||= item;
      draw();
      syncDirectories();
      list.lastElementChild.querySelector('input').focus();
    });
    header.append(node('h3', '', '下载保存目录'), add);
    section.append(header, list, feedback);
    host.append(section);
    let savedDirectories=JSON.stringify({directories:rows,defaultPath:preferred?.path||''});
    const directoryChange=settingsSession?.register('drive115-directories',async()=>{
      await ipc.invoke('drive115:directories', {directories:rows, defaultPath:preferred?.path});
      savedDirectories=JSON.stringify({directories:rows,defaultPath:preferred?.path||''});
      feedback.textContent = '下载目录已保存';
    });
    const syncDirectories=()=>directoryChange?.setDirty(JSON.stringify({directories:rows,defaultPath:preferred?.path||''})!==savedDirectories);

    function draw() {
      list.replaceChildren();
      for (const item of rows) {
        const line = node('div', 'drive-directory-row');
        const name = node('input');
        name.value = item.name;
        name.placeholder = '目录名称';
        name.setAttribute('aria-label', '目录名称');
        name.oninput = () => { item.name = name.value; feedback.textContent = ''; syncDirectories(); };
        const path = node('input');
        path.value = item.path;
        path.placeholder = '本地保存路径';
        path.setAttribute('aria-label', '本地保存路径');
        path.oninput = () => { item.path = path.value; feedback.textContent = ''; syncDirectories(); };
        const utilities = node('div', 'resource-actions');
        const browse = control('选择下载目录', async () => {
          try {
            const value = await ipc.invoke('drive115:browse');
            if (value) { item.path = value; draw(); syncDirectories(); }
          } catch (error) { feedback.textContent = errorMessage(error); }
        });
        const star = control(item === preferred ? '默认下载目录' : '设为默认下载目录', () => {
          preferred = item;
          draw();
          syncDirectories();
        });
        star.setAttribute('aria-pressed', String(item === preferred));
        const remove = control('移除下载目录', () => {
          rows.splice(rows.indexOf(item), 1);
          if (preferred === item) preferred = rows[0];
          draw();
          syncDirectories();
        });
        utilities.append(browse, star, remove);
        line.append(name, path, utilities);
        list.append(line);
      }
      if (!rows.length) list.append(node('p', 'inline-note', '添加目录后可在云下载时选择。'));
    }
    draw();
    await diskSettings(host,settingsSession);
  }

  async function diskSettings(host,settingsSession) {
    const section = node('section', 'settings-card organizer-form');
    const feedback = node('p', 'inline-note', '正在读取磁盘…');
    feedback.setAttribute('role', 'status');
    section.append(node('h3', '', '云下载本地并发'), feedback);
    host.append(section);
    let disks;
    try { disks = await ipc.invoke('drive115:disks'); }
    catch (error) { feedback.textContent = errorMessage(error); return; }
    if (!section.isConnected) return;
    if (!disks.length) {
      feedback.textContent = '暂时无法识别物理盘，本地下载将逐个运行。';
      return;
    }
    const hint = node('p', 'inline-note', '每块盘先跑 1 个任务，按磁盘负载和下载速度逐个增加。WebSeed 连接数在新任务启动时生效。');
    const fields = node('div', 'organizer-form-grid drive-concurrency-grid');
    let savedDisks=JSON.stringify(disks.map(({id,limit,webSeedConnections})=>({id,limit,webSeedConnections})));
    const diskChange=settingsSession?.register('drive115-disks',async()=>{
      await ipc.invoke('drive115:disk-limits', disks.map(({id, limit, webSeedConnections}) =>({id, limit, webSeedConnections})));
      savedDisks=JSON.stringify(disks.map(({id,limit,webSeedConnections})=>({id,limit,webSeedConnections})));
      feedback.textContent = '磁盘下载设置已保存';
    });
    const syncDisks=()=>diskChange?.setDirty(JSON.stringify(disks.map(({id,limit,webSeedConnections})=>({id,limit,webSeedConnections})))!==savedDisks);
    for (const disk of disks) {
      const field = node('label', 'organizer-field drive-concurrency-field');
      const limit = node('input');
      limit.type = 'number';
      limit.min = '1';
      limit.step = '1';
      limit.value = String(disk.limit);
      limit.setAttribute('aria-label', disk.mounts.join('、') + ' 任务上限');
      limit.oninput = () => { disk.limit = limit.valueAsNumber; feedback.textContent = ''; syncDisks(); };
      const connections = node('input');
      connections.type = 'number';
      connections.min = '1';
      connections.max = String(disk.maxWebSeedConnections);
      connections.step = '1';
      connections.value = String(disk.webSeedConnections);
      connections.setAttribute('aria-label', disk.mounts.join('、') + ' WebSeed 连接数');
      connections.oninput = () => { disk.webSeedConnections = connections.valueAsNumber; feedback.textContent = ''; syncDisks(); };
      field.append(node('span', '', disk.mounts.join('、') + ' · ' + disk.name),
        node('span', 'inline-note', '任务上限'), limit,
        node('span', 'inline-note', 'WebSeed 连接数'), connections);
      fields.append(field);
    }
    section.insertBefore(hint, feedback);
    section.insertBefore(fields, feedback);
    feedback.textContent = '';
  }

  return {open, settings};
}

module.exports = {createDrive115UI};
