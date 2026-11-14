const fs = require('node:fs/promises');

const ID = {
  ebml: 0x1a45dfa3, docType: 0x4282, segment: 0x18538067,
  seekHead: 0x114d9b74, seek: 0x4dbb, seekId: 0x53ab, seekPosition: 0x53ac,
  info: 0x1549a966, timeScale: 0x2ad7b1, duration: 0x4489,
  tracks: 0x1654ae6b, track: 0xae, trackType: 0x83, trackNumber: 0xd7, codec: 0x86,
  language: 0x22b59c, title: 0x536e, cluster: 0x1f43b675,
  attachments: 0x1941a469, attachment: 0x61a7, filename: 0x466e, mime: 0x4660,
};
const subtitleCodecs = new Map([
  ['S_TEXT/UTF8', 'subrip'], ['S_TEXT/ASCII', 'text'], ['S_TEXT/ASS', 'ass'],
  ['S_TEXT/SSA', 'ass'], ['S_HDMV/PGS', 'hdmv_pgs_subtitle'], ['S_VOBSUB', 'dvd_subtitle'],
]);
const fontCodecs = new Map([
  ['application/x-truetype-font', 'ttf'], ['application/vnd.ms-opentype', 'otf'],
  ['application/x-font', 'ttf'],
]);

function invalid() {
  throw Error('无法直接读取此 MKV 的轨道信息');
}

function vint(buffer, offset, id = false) {
  const first = buffer[offset];
  if (!first) invalid();
  const length = Math.clz32(first) - 23;
  if (offset + length > buffer.length || (id && length > 4)) invalid();
  let value = BigInt(id ? first : first & (0xff >> length));
  for (let i = 1; i < length; i++) value = value * 256n + BigInt(buffer[offset + i]);
  const unknown = !id && value === (1n << BigInt(7 * length)) - 1n;
  if (!unknown && value > BigInt(Number.MAX_SAFE_INTEGER)) invalid();
  return {length, value: Number(value), unknown};
}

function uint(buffer) {
  if (!buffer?.length || buffer.length > 8) invalid();
  let value = 0;
  for (const byte of buffer) value = value * 256 + byte;
  if (!Number.isSafeInteger(value)) invalid();
  return value;
}

async function readMatroskaMetadata(file) {
  const handle = await fs.open(file, 'r');
  try {
    const {size} = await handle.stat();
    if (!Number.isSafeInteger(size)) invalid();
    let reads = 0, bytes = 0;
    async function read(position, length) {
      bytes += length;
      if (++reads > 12000 || length > 65536 || bytes > 2 * 1024 * 1024) invalid();
      const buffer = Buffer.allocUnsafe(length);
      const {bytesRead} = await handle.read(buffer, 0, length, position);
      if (bytesRead !== length) invalid();
      return buffer;
    }
    async function element(position, end) {
      const buffer = await read(position, Math.min(12, end - position));
      const id = vint(buffer, 0, true);
      const length = vint(buffer, id.length);
      const start = position + id.length + length.length;
      if (!Number.isSafeInteger(start) || start > end || (!length.unknown && length.value > end - start)) invalid();
      return {id: id.value, start, end: length.unknown ? end : start + length.value, unknown: length.unknown};
    }
    async function* children(parent) {
      for (let position = parent.start; position < parent.end;) {
        const child = await element(position, parent.end);
        yield child;
        if (child.unknown) invalid();
        position = child.end;
      }
    }
    async function fields(parent, ids) {
      const values = new Map();
      for await (const child of children(parent)) {
        if (!ids.includes(child.id)) continue;
        if (child.unknown || values.has(child.id)) invalid();
        values.set(child.id, await read(child.start, child.end - child.start));
      }
      return values;
    }

    const header = await element(0, size);
    if (header.id !== ID.ebml || header.unknown) invalid();
    const docType = (await fields(header, [ID.docType])).get(ID.docType)?.toString();
    if (docType !== 'matroska') invalid();
    const segment = await element(header.end, size);
    if (segment.id !== ID.segment || segment.end !== size) invalid();
    const wanted = [ID.info, ID.tracks, ID.attachments];
    const top = new Map(), offsets = new Map();
    let seekHead, reachedCluster = false;
    for await (const child of children(segment)) {
      if (child.id === ID.cluster) {
        reachedCluster = true;
        break;
      }
      if (child.unknown) invalid();
      if (child.id === ID.seekHead) seekHead ??= child;
      if (wanted.includes(child.id)) {
        if (top.has(child.id)) invalid();
        top.set(child.id, child);
      }
    }
    if (seekHead) for await (const child of children(seekHead)) {
      if (child.id !== ID.seek || child.unknown) continue;
      const values = await fields(child, [ID.seekId, ID.seekPosition]);
      const id = uint(values.get(ID.seekId));
      if (!wanted.includes(id)) continue;
      const offset = uint(values.get(ID.seekPosition));
      if (offsets.has(id) || offset >= segment.end - segment.start) invalid();
      offsets.set(id, offset);
      const target = await element(segment.start + offset, segment.end);
      if (target.id !== id || target.unknown || (top.has(id) && top.get(id).start !== target.start)) invalid();
      top.set(id, target);
    }
    if (!top.has(ID.info) || !top.has(ID.tracks) ||
        (reachedCluster && !top.has(ID.attachments) && !(offsets.has(ID.info) && offsets.has(ID.tracks)))) invalid();

    const timing = await fields(top.get(ID.info), [ID.duration, ID.timeScale]);
    const duration = timing.get(ID.duration);
    const ticks = duration?.length === 4 ? duration.readFloatBE() : duration?.length === 8 ? duration.readDoubleBE() : NaN;
    const scale = timing.has(ID.timeScale) ? uint(timing.get(ID.timeScale)) : 1000000;
    const durationSeconds = ticks * scale / 1e9;
    if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) invalid();

    let streamIndex = 0, video = false;
    const internal = [], attachments = [], trackNumbers = new Set();
    for await (const child of children(top.get(ID.tracks))) {
      if (child.id !== ID.track) continue;
      const values = await fields(child, [ID.trackType, ID.trackNumber, ID.codec, ID.language, ID.title]);
      const type = uint(values.get(ID.trackType));
      const number = uint(values.get(ID.trackNumber));
      const codecId = values.get(ID.codec)?.toString();
      if (!number || trackNumbers.has(number) || !codecId) invalid();
      trackNumbers.add(number);
      if (type === 1) video = true;
      if (type === 17) {
        const codec = subtitleCodecs.get(codecId);
        if (!codec) invalid();
        internal.push({streamIndex, subtitleIndex: internal.length, codec,
          language: values.get(ID.language)?.toString() ?? 'eng', title: values.get(ID.title)?.toString() ?? ''});
      }
      if (![1, 2, 17].includes(type)) invalid();
      streamIndex++;
    }
    if (!video) invalid();

    if (top.has(ID.attachments)) for await (const child of children(top.get(ID.attachments))) {
      if (child.id !== ID.attachment) continue;
      // EBML gives each element's extent. Skip FileData and read only its sibling metadata.
      const values = await fields(child, [ID.filename, ID.mime]);
      const filename = values.get(ID.filename)?.toString();
      const mime = values.get(ID.mime)?.toString();
      const codec = fontCodecs.get(mime);
      if (!filename || !codec) invalid();
      attachments.push({streamIndex: streamIndex++, attachmentIndex: attachments.length, codec, filename, mime});
    }
    return {durationSeconds, internal, attachments};
  } finally {
    await handle.close();
  }
}

module.exports = {readMatroskaMetadata};
