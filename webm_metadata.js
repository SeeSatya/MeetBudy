/* Finalize MediaRecorder WebM/Matroska containers without changing encoded media.
 * Read headers and small block prefixes through Blob slices; keep cluster bytes
 * as Blob slices instead of copying a potentially multi-hour recording into RAM.
 */
(function () {
  'use strict';
  if (window.MeetBudyMetadata) return;
  const ID = { EBML: 0x1a45dfa3, SEGMENT: 0x18538067, INFO: 0x1549a966,
    TRACKS: 0x1654ae6b, CLUSTER: 0x1f43b675, CUES: 0x1c53bb6b, SEEK: 0x114d9b74 };
  const levelOne = new Set([ID.INFO, ID.TRACKS, ID.CLUSTER, ID.CUES, ID.SEEK, 0x1254c367, 0x1941a469, 0x1043a770]);
  const fail = message => { throw new Error('Recording metadata: ' + message); };
  function vint(bytes, offset, identifier = false) {
    const first = bytes[offset];
    if (!first) fail('invalid EBML integer');
    let width = 1, mask = 128;
    while (!(first & mask)) { width++; mask /= 2; }
    if (width > (identifier ? 4 : 8) || offset + width > bytes.length) fail('truncated EBML integer');
    let value = identifier ? first : first & (mask - 1), unknown = !identifier && value === mask - 1;
    for (let i = 1; i < width; i++) { value = value * 256 + bytes[offset + i]; unknown = unknown && bytes[offset + i] === 255; }
    if (!unknown && !Number.isSafeInteger(value)) fail('EBML integer exceeds safe file size');
    return { value, width, unknown };
  }
  function uint(bytes) { let value = 0; for (const byte of bytes) value = value * 256 + byte; if (!Number.isSafeInteger(value)) fail('integer overflow'); return value; }
  function encodeUInt(value, width) {
    if (!Number.isSafeInteger(value) || value < 0) fail('invalid integer value');
    if (!width) { width = 1; while (value >= 256 ** width) width++; }
    const bytes = new Uint8Array(width);
    for (let i = width - 1; i >= 0; i--) { bytes[i] = value % 256; value = Math.floor(value / 256); }
    if (value) fail('integer does not fit');
    return bytes;
  }
  function size(value) {
    let width = 1; while (value >= 2 ** (7 * width) - 1) width++;
    if (width > 8) fail('container too large');
    const bytes = encodeUInt(value, width); bytes[0] |= 2 ** (8 - width); return bytes;
  }
  function join(parts) { const output = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let offset = 0; for (const p of parts) { output.set(p, offset); offset += p.length; } return output; }
  function element(id, payload) { return join([encodeUInt(id), size(payload.length), payload]); }
  const number = (id, value, width) => element(id, encodeUInt(value, width));
  function float(id, value) { const bytes = new Uint8Array(8); new DataView(bytes.buffer).setFloat64(0, value); return element(id, bytes); }
  function parseChildren(bytes) {
    const children = []; let offset = 0;
    while (offset < bytes.length) {
      const id = vint(bytes, offset, true), length = vint(bytes, offset + id.width);
      const dataStart = offset + id.width + length.width, end = dataStart + length.value;
      if (length.unknown || end > bytes.length) fail('truncated metadata element');
      children.push({ id: id.value, raw: bytes.subarray(offset, end), data: bytes.subarray(dataStart, end) }); offset = end;
    }
    return children;
  }
  const assHeader = [
    '[Script Info]', 'ScriptType: v4.00+', 'PlayResX: 1280', 'PlayResY: 720', 'WrapStyle: 0', '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    'Style: Chat,Arial,24,&H00FFE6F5,&H00FFE6F5,&H16360D2A,&H16360D2A,0,0,0,0,100,100,0,0,3,7,0,1,58,58,42,1',
    '', '[Events]', 'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text', '',
  ].join('\n');

  function avatarDrawings(pixels) {
    if (typeof pixels !== 'string' || !/^[\x20-\x5f]{400}$/.test(pixels)) return [];
    // Clip the 40×40 drawing to a circle in ASS script coordinates.
    const circle = '\\clip(m 71 638 b 82 638 91 647 91 658 91 669 82 678 71 678 ' +
      '60 678 51 669 51 658 51 647 60 638 71 638)';
    const paths = new Map();
    for (let y = 0; y < 20; y++) {
      for (let x = 0; x < 20;) {
        const color = pixels.charCodeAt(y * 20 + x) - 32;
        let end = x + 1;
        while (end < 20 && pixels[y * 20 + end] === pixels[y * 20 + x]) end++;
        const left = x * 2, right = end * 2, top = y * 2, bottom = top + 2;
        paths.set(color, (paths.get(color) || '') + ' m ' + left + ' ' + top +
          ' l ' + right + ' ' + top + ' ' + right + ' ' + bottom + ' ' + left + ' ' + bottom);
        x = end;
      }
    }
    return [...paths].map(([color, path]) => {
      const bgr = [color & 3, (color >> 2) & 3, color >> 4].map(value => (value * 85).toString(16).padStart(2, '0')).join('');
      return '{\\an7\\pos(51,638)' + circle + '\\bord0\\shad0\\1c&H' + bgr + '&\\p1}' + path;
    });
  }

  function chatPreview(text, limit) {
    const characters = Array.from(text);
    const lines = text.split(/\r\n?|\n/);
    let remaining = limit;
    const preview = [];
    for (const line of lines) {
      if (preview.length === 3 || remaining === 0) break;
      const part = Array.from(line).slice(0, remaining);
      preview.push(part.join(''));
      remaining -= part.length;
    }
    const shown = preview.join('\n');
    const truncated = (remaining === 0 && characters.length > limit) || lines.length > preview.length;
    return truncated ? shown.trimEnd() + '…' : shown;
  }

  function chatCues(messages, scale) {
    const groups = new Map();
    // Keep literal chat content from injecting ASS override tags.
    const plain = text => text.replace(/[\\{}]/g, char => ({ '\\': '\uff3c', '{': '\uff5b', '}': '\uff5d' })[char])
      .replace(/\r\n?|\n/g, '\\N').replace(/[\x00-\x1f\x7f]/g, ' ');
    for (const message of messages) {
      const time = Math.floor(message.elapsed * 1000000 / scale);
      if (!groups.has(time)) groups.set(time, []);
      groups.get(time).push(message);
    }
    const times = [...groups.keys()].sort((a, b) => a - b);
    let order = 0;
    const drawingCache = new Map();
    return times.map((time, index) => {
      const end = Math.min(times[index + 1] ?? Infinity, time + Math.ceil(6000 * 1000000 / scale));
      const group = groups.get(time);
      const latest = group.at(-1);
      const pixels = group.every(message => message.sender === latest.sender && message.avatarUrl === latest.avatarUrl)
        ? latest.avatarPixels : null;
      if (!drawingCache.has(pixels)) drawingCache.set(pixels, avatarDrawings(pixels));
      const drawings = drawingCache.get(pixels);
      const lines = group.slice(0, 3).map(({ sender, text }) => {
        const preview = group.length === 1 ? chatPreview(text, 220) : chatPreview(text.replace(/\r\n?|\n/g, ' '), 65);
        return '{\\1c&HFFAAE0&\\b1}' + plain(chatPreview(sender, 48)) + ':{\\rChat} ' + plain(preview);
      });
      if (group.length > lines.length) lines.push('…');
      const packets = [order++ + ',0,Chat,,' + (drawings.length ? 108 : 0) + ',0,0,,' + lines.join('\\N')];
      for (const drawing of drawings) packets.push(order++ + ',1,Chat,,0,0,0,,' + drawing);
      return { time, end, packets };
    });
  }

  function subtitleGroup(cue, relative, end, track, encoder) {
    const prefix = join([size(track), encodeUInt(relative & 0xffff, 2), new Uint8Array(1)]);
    return join(cue.packets.map(packet => element(0xa0, join([
      element(0xa1, join([prefix, encoder.encode(packet)])),
      number(0x9b, end - cue.time),
    ]))));
  }

  async function finalize(blob, options = {}) {
    const signal = options.signal;
    let cacheStart = -1, cache = new Uint8Array();
    const check = () => { if (signal?.aborted) throw new Error('Recording metadata cancelled'); };
    async function read(offset, count) {
      check(); if (offset < 0 || count < 0 || offset + count > blob.size) fail('truncated recording');
      if (count > 65536) { const result = new Uint8Array(await blob.slice(offset, offset + count).arrayBuffer()); check(); return result; }
      if (offset < cacheStart || offset + count > cacheStart + cache.length) {
        cacheStart = offset; cache = new Uint8Array(await blob.slice(offset, Math.min(blob.size, offset + 65536)).arrayBuffer()); check();
      }
      return cache.subarray(offset - cacheStart, offset - cacheStart + count);
    }
    async function header(offset, limit) {
      const bytes = await read(offset, Math.min(12, limit - offset));
      const id = vint(bytes, 0, true), length = vint(bytes, id.width), start = offset + id.width + length.width;
      const end = length.unknown ? limit : start + length.value;
      if (end > limit || start > limit) fail('truncated element');
      return { id: id.value, offset, start, end, unknown: length.unknown };
    }
    const ebml = await header(0, blob.size);
    if (ebml.id !== ID.EBML || ebml.unknown || ebml.end - ebml.start > 65536) fail('missing EBML header');
    const segment = await header(ebml.end, blob.size);
    if (segment.id !== ID.SEGMENT) fail('missing Segment');
    // MediaRecorder writes an open Segment. Recover files previously damaged by
    // the first-chunk fixer as well: later complete Clusters still belong to it.
    const limit = blob.size;
    const entries = []; let cursor = segment.start, info, tracks;
    while (cursor < limit) {
      const entry = await header(cursor, limit);
      if (entry.id === ID.CLUSTER) {
        let pos = entry.start;
        while (pos < entry.end) {
          const child = await header(pos, entry.end);
          if (entry.unknown && levelOne.has(child.id)) break;
          if (child.unknown) fail('unsupported open cluster child');
          pos = child.end;
        }
        entry.end = pos;
      } else if (entry.unknown) fail('unsupported open metadata element');
      if (entry.end <= cursor) fail('non-advancing container');
      if (entry.id === ID.INFO) { if (info) fail('multiple Info elements'); info = entry; }
      if (entry.id === ID.TRACKS) { if (tracks) fail('multiple Tracks elements'); tracks = entry; }
      if (![ID.SEEK, ID.CUES, 0xbf].includes(entry.id)) entries.push(entry);
      cursor = entry.end;
    }
    if (!info || !tracks || info.end - info.start > 1048576 || tracks.end - tracks.start > 1048576) fail('missing or oversized track metadata');
    const infoChildren = parseChildren(await read(info.start, info.end - info.start));
    const scale = uint(infoChildren.find(child => child.id === 0x2ad7b1)?.data || new Uint8Array([15, 66, 64]));
    if (!scale) fail('invalid TimestampScale');
    const trackInfo = new Map();
    const trackChildren = parseChildren(await read(tracks.start, tracks.end - tracks.start));
    const usedUids = new Set();
    for (const entry of trackChildren.filter(child => child.id === 0xae)) {
      const children = parseChildren(entry.data), value = id => children.find(child => child.id === id)?.data;
      const id = uint(value(0xd7) || new Uint8Array());
      if (!id || trackInfo.has(id)) fail('invalid track number');
      if (value(0x73c5)) usedUids.add([...value(0x73c5)].join());
      const codec = String.fromCharCode(...(value(0x86) || []));
      trackInfo.set(id, { type: uint(value(0x83) || new Uint8Array()), codec,
        duration: value(0x23e383) ? uint(value(0x23e383)) / scale : 0 });
    }
    const video = [...trackInfo].find(([, track]) => track.type === 1)?.[0];
    const cueTrack = video || [...trackInfo].find(([, track]) => track.type === 2)?.[0];
    if (!cueTrack) fail('no playable media tracks');
    const subtitles = video && options.chatMessages?.length ? chatCues(options.chatMessages, scale) : [];
    let nextSubtitle = 0;
    let duration = 0, blocks = 0;
    const cues = [], lastTimes = new Map();
    async function block(entry, timestamp, cluster, groupDuration, keyframe, cueOffset = entry.offset) {
      const prefix = await read(entry.start, Math.min(16, entry.end - entry.start));
      const track = vint(prefix, 0), p = track.width;
      if (prefix.length < p + 3 || track.unknown || !trackInfo.has(track.value)) fail('invalid media block');
      let relative = prefix[p] * 256 + prefix[p + 1]; if (relative >= 32768) relative -= 65536;
      const time = timestamp + relative, spec = trackInfo.get(track.value), flags = prefix[p + 2];
      if (time < 0) fail('negative media timestamp');
      const lace = (flags & 6) >> 1, frames = lace ? (prefix[p + 3] ?? 0) + 1 : 1;
      let tail = groupDuration || spec.duration * frames;
      if (!lace && spec.codec === 'A_OPUS' && prefix.length > p + 3) {
        const toc = prefix[p + 3], config = toc >> 3;
        const ms = config < 12 ? [10, 20, 40, 60][config % 4] : config < 16 ? [10, 20][config % 2] : [2.5, 5, 10, 20][config % 4];
        const count = (toc & 3) === 0 ? 1 : (toc & 3) === 3 ? (prefix[p + 4] || 0) & 63 : 2;
        tail = ms * count * 1000000 / scale;
      }
      while (nextSubtitle < subtitles.length && subtitles[nextSubtitle].time <= time) {
        (cluster.subtitles ??= []).push({ ...subtitles[nextSubtitle++], offset: cueOffset });
      }
      const previous = lastTimes.get(track.value);
      if (!tail && previous !== undefined && time > previous) tail = time - previous;
      lastTimes.set(track.value, time);
      duration = Math.max(duration, time + tail); blocks++;
      if (track.value === cueTrack && (video ? keyframe ?? !!(flags & 128) : !cluster.cued)) {
        cues.push({ time, cluster, relative: cueOffset - cluster.start }); cluster.cued = true;
      }
    }
    for (const cluster of entries.filter(entry => entry.id === ID.CLUSTER)) {
      let pos = cluster.start, timestamp = null;
      while (pos < cluster.end) {
        const child = await header(pos, cluster.end);
        if (child.unknown) fail('unsupported cluster child');
        if (child.id === 0xe7) cluster.timestamp = timestamp = uint(await read(child.start, child.end - child.start));
        else if ([0xa3, 0xa0].includes(child.id)) {
          if (timestamp === null) fail('cluster has no timestamp');
          if (child.id === 0xa3) await block(child, timestamp, cluster);
          else {
            let p = child.start, media, span = 0, reference = false;
            while (p < child.end) {
              const member = await header(p, child.end); if (member.unknown) fail('unsupported BlockGroup child');
              if (member.id === 0xa1) media = member;
              if (member.id === 0x9b) span = uint(await read(member.start, member.end - member.start));
              if (member.id === 0xfb) reference = true;
              p = member.end;
            }
            if (!media) fail('BlockGroup has no Block');
            await block(media, timestamp, cluster, span, !reference, child.offset);
          }
        }
        pos = child.end;
      }
    }
    if (!blocks || !duration || !cues.length) fail('no complete seekable media');
    const lastCluster = entries.findLast(entry => entry.timestamp !== undefined);
    while (nextSubtitle < subtitles.length && subtitles[nextSubtitle].time < duration) {
      (lastCluster.subtitles ??= []).push({ ...subtitles[nextSubtitle++], offset: lastCluster.end });
    }
    const hasSubtitles = nextSubtitle > 0;
    let subtitleTrack = 1;
    while (trackInfo.has(subtitleTrack)) subtitleTrack++;
    let subtitleUid = subtitleTrack;
    while (usedUids.has([...encodeUInt(subtitleUid)].join())) subtitleUid++;
    const encoder = hasSubtitles ? new TextEncoder() : null;
    const text = (id, value) => element(id, encoder.encode(value));
    const newTracks = hasSubtitles && element(ID.TRACKS, join([
      ...trackChildren.filter(child => child.id !== 0xbf).map(child => child.raw),
      element(0xae, join([
        number(0xd7, subtitleTrack), number(0x73c5, subtitleUid), number(0x83, 17),
        number(0x88, 1), number(0x9c, 0), text(0x536e, 'In-call chat'), text(0x22b59c, 'und'),
        text(0x86, 'S_TEXT/ASS'), text(0x63a2, assHeader),
      ])),
    ]));
    const newInfo = element(ID.INFO, join([...infoChildren.filter(child => ![0x4489, 0xbf].includes(child.id)).map(child => child.raw), float(0x4489, duration)]));
    const h264 = [...trackInfo.values()].some(track => !['V_VP8', 'V_VP9', 'V_AV1', 'A_OPUS', 'A_VORBIS'].includes(track.codec));
    const ebmlChildren = parseChildren(await read(ebml.start, ebml.end - ebml.start));
    const originalDocType = String.fromCharCode(...(ebmlChildren.find(child => child.id === 0x4282)?.data || []));
    const matroska = hasSubtitles || h264 || originalDocType === 'matroska';
    const newEbml = element(ID.EBML, join(ebmlChildren.filter(child => child.id !== 0xbf).map(child => child.id === 0x4282 && matroska
      ? element(0x4282, new Uint8Array([... 'matroska'].map(c => c.charCodeAt(0)))) : child.raw)));
    const seek = positions => element(ID.SEEK, join([ID.INFO, ID.TRACKS, ID.CUES].map(id => element(0x4dbb,
      join([element(0x53ab, encodeUInt(id)), number(0x53ac, positions.get(id) || 0, 8)])))));
    const positions = new Map(), parts = []; let offset = seek(positions).length;
    for (const entry of entries) {
      if (entry.id === ID.CLUSTER) {
        const clusterParts = [], after = [];
        let start = entry.start, length = entry.end - entry.start;
        if (entry.subtitles?.length) {
          const first = await header(start, entry.end);
          if (first.id === 0xbf) {
            start = first.end;
            entry.removed = start - entry.start;
            length -= entry.removed;
          }
        }
        for (const cue of entry.subtitles || []) {
          const end = Math.min(cue.end, Math.ceil(duration));
          if (end <= cue.time) continue;
          const relative = cue.time - entry.timestamp;
          if (relative < -32768 || relative > 32767) {
            // Long gaps can exceed the signed Block timestamp range.
            const standalone = element(ID.CLUSTER, join([
              number(0xe7, cue.time), subtitleGroup(cue, 0, end, subtitleTrack, encoder),
            ]));
            if (relative < 0) { parts.push(standalone); offset += standalone.length; }
            else after.push(standalone);
            continue;
          }
          const group = subtitleGroup(cue, relative, end, subtitleTrack, encoder);
          clusterParts.push(blob.slice(start, cue.offset), group);
          (entry.insertions ??= []).push({ at: cue.offset - entry.start, length: group.length });
          length += group.length;
          start = cue.offset;
        }
        clusterParts.push(blob.slice(start, entry.end));
        const part = new Blob([encodeUInt(ID.CLUSTER), size(length), ...clusterParts]);
        entry.position = offset;
        parts.push(part, ...after);
        offset += part.size + after.reduce((total, cluster) => total + cluster.length, 0);
        continue;
      }
      positions.set(entry.id, offset);
      const part = entry.id === ID.INFO ? newInfo : entry.id === ID.TRACKS && newTracks ? newTracks : blob.slice(entry.offset, entry.end);
      parts.push(part); offset += part.size ?? part.length;
    }
    for (const cue of cues) {
      cue.adjusted = cue.relative - (cue.cluster.removed || 0);
      for (const insert of cue.cluster.insertions || []) {
        if (insert.at > cue.relative) break;
        cue.adjusted += insert.length;
      }
    }
    positions.set(ID.CUES, offset);
    cues.sort((a, b) => a.time - b.time);
    const newCues = element(ID.CUES, join(cues.map(cue => element(0xbb, join([
      number(0xb3, Math.floor(cue.time)), element(0xb7, join([number(0xf7, cueTrack),
        number(0xf1, cue.cluster.position, 8), number(0xf0, cue.adjusted)])),
    ])))));
    const body = new Blob([seek(positions), ...parts, newCues]);
    const type = matroska ? 'video/x-matroska' : video ? 'video/webm' : 'audio/webm';
    check();
    return { blob: new Blob([newEbml, encodeUInt(ID.SEGMENT), size(body.size), body], { type }),
      durationMs: duration * scale / 1000000, extension: matroska ? 'mkv' : 'webm', blocks, cues: cues.length, hasSubtitles };
  }
  window.MeetBudyMetadata = { finalize };
})();
