'use strict';

const {execFile} = require('node:child_process');
const {createHash} = require('node:crypto');
const {realpath} = require('node:fs/promises');
const {promisify} = require('node:util');

const run = promisify(execFile);
const limitsKey = 'resources.drive115DiskLimits';
const sampleInterval = 5000;
const maxSampleAge = 15000;
const observationTime = 30000;
const retryDelay = 90000;

// Raw values let us measure read and write latency over the same interval
// without depending on the language of the Windows counter names.
const query = `
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$ErrorActionPreference = 'Stop'
$storage = 'root/Microsoft/Windows/Storage'
$disks = @(Get-CimInstance -Namespace $storage -ClassName MSFT_Disk | Select-Object Number,UniqueId,FriendlyName)
$partitions = @(Get-CimInstance -Namespace $storage -ClassName MSFT_Partition | Select-Object DiskNumber,AccessPaths)
$counters = @(try {
  Get-CimInstance Win32_PerfRawData_PerfDisk_PhysicalDisk | Select-Object Name,AvgDisksecPerRead,AvgDisksecPerRead_Base,AvgDisksecPerWrite,AvgDisksecPerWrite_Base,CurrentDiskQueueLength,Frequency_PerfTime,Timestamp_PerfTime
} catch {})
@{ disks=$disks; partitions=$partitions; counters=$counters } | ConvertTo-Json -Depth 5 -Compress
`;

async function readWindowsDisks() {
  if (process.platform !== 'win32') return {disks:[], partitions:[], counters:[]};
  const {stdout} = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', query],
    {windowsHide:true, timeout:8000});
  return JSON.parse(stdout);
}

function mountPath(value) {
  return value.replace(/^\\\\\?\\([a-z]:)/i, '$1').replaceAll('/', '\\').replace(/\\+$/, '').toLowerCase() + '\\';
}

function diskLatency(current, previous, kind) {
  const field = 'AvgDisksecPer' + kind;
  const count = current[field + '_Base'] - previous[field + '_Base'];
  const ticks = current[field] - previous[field];
  if (count < 0 || ticks < 0) return null;
  return count ? ticks * 1000 / current.Frequency_PerfTime / count : 0;
}

class Drive115Disks {
  constructor(read = readWindowsDisks, resolve = realpath, now = Date.now) {
    this.read = read;
    this.resolve = resolve;
    this.now = now;
    this.disks = [];
    this.paths = new Map();
    this.previous = new Map();
    this.requestedAt = -Infinity;
  }

  refresh() {
    if (this.pending) return this.pending;
    if (this.now() - this.requestedAt < sampleInterval) return null;
    this.requestedAt = this.now();
    this.pending = this.read().then(({disks, partitions, counters}) => {
      const now = this.now();
      const samples = new Map(counters.flatMap(counter => {
        const match = /^(\d+)(?:\s|$)/.exec(counter.Name);
        return match ? [[Number(match[1]), counter]] : [];
      }));
      const ids = disks.map(disk => disk.UniqueId?.trim());
      const next = new Map();
      const last = new Map(this.disks.map(disk => [disk.id, disk.sample]));
      this.disks = disks.flatMap((disk, index) => {
        const mounts = partitions.filter(part => part.DiskNumber === disk.Number)
          .flatMap(part => part.AccessPaths || []).filter(value => /^[a-z]:[\\/]/i.test(value));
        if (!mounts.length) return [];
        const unique = ids[index];
        const stable = unique && ids.indexOf(unique) === ids.lastIndexOf(unique);
        const id = stable ? createHash('sha256').update(unique).digest('hex') : 'disk-' + disk.Number;
        const current = samples.get(disk.Number);
        const previous = this.previous.get(id);
        if (current) next.set(id, current);
        let sample = null;
        if (previous && current?.Timestamp_PerfTime > previous.Timestamp_PerfTime && current.Frequency_PerfTime > 0 &&
            (current.Timestamp_PerfTime - previous.Timestamp_PerfTime) / current.Frequency_PerfTime <= maxSampleAge / 1000) {
          const read = diskLatency(current, previous, 'Read');
          const write = diskLatency(current, previous, 'Write');
          if (Number.isFinite(read) && Number.isFinite(write))
            sample = {at:now, latency:Math.max(read, write), queue:current.CurrentDiskQueueLength};
        }
        return [{id, name:disk.FriendlyName, mounts:mounts.sort(), sample:sample || last.get(id) || null}];
      });
      this.previous = next;
    }).catch(() => {
      this.previous.clear();
    }).finally(() => {
      this.pending = null;
      this.ready = true;
    });
    return this.pending;
  }

  locate(root, changed, recheck = true) {
    let entry = this.paths.get(root);
    if (!entry || (recheck && !entry.resolving && this.now() - entry.at >= (entry.path ? 60000 : sampleInterval))) {
      entry = {at:this.now(), pending:true, resolving:true};
      this.paths.set(root, entry);
      // A stalled or unplugged disk must not stall the scheduler itself.
      const timer = setTimeout(() => { entry.pending = false; changed(); }, 2500);
      timer.unref();
      this.resolve(root).then(value => { entry.path = mountPath(value); }).catch(() => {}).finally(() => {
        clearTimeout(timer);
        entry.pending = false;
        entry.resolving = false;
        changed();
      });
    }
    if (entry.pending) return undefined;
    if (!entry.path) return null;
    const matches = this.disks.flatMap(disk => disk.mounts.map(mount => [mountPath(mount), disk]))
      .filter(([mount]) => entry.path.startsWith(mount))
      .sort(([left], [right]) => right.length - left.length);
    if (matches[0] && matches[1]?.[0] === matches[0][0] && matches[1][1].id !== matches[0][1].id) return null;
    return matches[0]?.[1] || null;
  }

  settings(store) {
    const saved = store.get(limitsKey, {});
    return this.disks.map(({id, name, mounts}) => ({id, name, mounts,
      limit:Number.isSafeInteger(saved[id]) && saved[id] > 0 ? saved[id] : 2}));
  }

  setLimits(store, entries) {
    if (!Array.isArray(entries) || entries.some(entry => !this.disks.some(disk => disk.id === entry?.id) ||
        !Number.isSafeInteger(entry.limit) || entry.limit < 1)) throw Error('磁盘并发上限须为正整数');
    const saved = {...store.get(limitsKey, {})};
    for (const {id, limit} of entries) saved[id] = limit;
    store.set(limitsKey, saved);
  }
}

function average(values) {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

class Drive115DiskConcurrency {
  reset() {
    this.window = [];
    this.pressure = 0;
    this.baseline = null;
    this.trialAt = null;
  }

  constructor() {
    this.retryAt = 0;
    this.reset();
  }

  observe(now, sample, active, speed, limit) {
    const trial = this.trialAt !== null;
    if (trial ? active !== this.trialActive : active !== this.active) this.reset();
    this.active = active;
    if (active > limit) {
      this.reset();
      return 'hold';
    }
    const fresh = sample && now - sample.at <= maxSampleAge;
    if (active > 1 && !fresh) return this.lower(now);
    if (!active || !fresh || !(speed > 0)) this.window = [];
    if (!fresh || sample.at === this.lastSampleAt || !active) return this.canTrial(now, limit, fresh);
    if (this.lastSampleAt !== undefined && sample.at - this.lastSampleAt > maxSampleAge) {
      this.window = [];
      this.pressure = 0;
    }
    this.lastSampleAt = sample.at;

    const busy = sample.latency > Math.max(35, 2 * (this.baseline?.latency || 0)) || sample.queue >= 2 ||
      (sample.queue > 0 && speed === 0);
    this.pressure = busy ? this.pressure + 1 : 0;
    if (active > 1 && this.pressure >= 3) return this.lower(now);
    if (!busy && sample.latency <= 25 && speed > 0) this.addSample(sample, speed);
    else this.window = [];
    if (this.trialAt !== null) {
      if (this.window.at(-1)?.at - this.window[0]?.at >= observationTime) {
        if (average(this.window.map(item => item.speed)) < this.baseline.speed * 1.15) return this.lower(now);
        this.trialAt = null;
      } else if (now - this.trialAt >= observationTime * 2) return this.lower(now);
      return 'hold';
    }
    return this.canTrial(now, limit, fresh);
  }

  addSample(sample, speed) {
    this.window.push({...sample, speed});
    while (this.window.length > 1 && sample.at - this.window[1].at >= observationTime) this.window.shift();
  }

  canTrial(now, limit, fresh) {
    return fresh && this.active > 0 && this.active < limit && now >= this.retryAt && this.trialAt === null &&
      this.window.at(-1)?.at - this.window[0]?.at >= observationTime ? 'trial' : 'hold';
  }

  beginTrial(now) {
    this.baseline = {latency:average(this.window.map(item => item.latency)),
      speed:average(this.window.map(item => item.speed))};
    this.window = [];
    this.trialAt = now;
    this.trialActive = this.active + 1;
  }

  lower(now) {
    this.retryAt = now + retryDelay;
    return 'lower';
  }
}

module.exports = {Drive115Disks, Drive115DiskConcurrency};
