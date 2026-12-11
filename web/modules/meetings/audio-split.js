// Splits an uploaded recording into small, self-contained pieces that can be
// transcribed one by one -- without decoding the whole file, which on an
// iPhone would need gigabytes of memory for a two-hour meeting.
//
// iPhone Voice Memos (Röstmemon) saves .m4a: AAC audio inside an MP4
// container. Byte-slicing that file breaks it (only the start has the
// header), so we read the MP4 sample tables and re-wrap the AAC frames as
// ADTS (.aac) pieces. Every ADTS frame carries its own header, so each piece
// plays/decodes on its own. No decoding, no re-encoding: fast and low memory.
//
// Other formats: MP3 is split on frame boundaries; anything else (WAV etc.)
// falls back to decodeAudioData in the page, which is fine for short files.

const SAMPLE_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

function readBoxes(view, start, end) {
  const boxes = [];
  let p = start;
  while (p + 8 <= end) {
    let size = view.getUint32(p);
    const type = String.fromCharCode(view.getUint8(p + 4), view.getUint8(p + 5), view.getUint8(p + 6), view.getUint8(p + 7));
    let header = 8;
    if (size === 1) { size = Number(view.getBigUint64(p + 8)); header = 16; }
    else if (size === 0) size = end - p;
    if (size < header || p + size > end) break;
    boxes.push({ type, start: p, dataStart: p + header, end: p + size });
    p += size;
  }
  return boxes;
}

const child = (view, box, type) => readBoxes(view, box.dataStart, box.end).find((b) => b.type === type);

function path(view, box, types) {
  let b = box;
  for (const t of types) { b = b && child(view, b, t); }
  return b;
}

// AudioSpecificConfig lives in esds as descriptor tag 0x05.
function parseEsds(view, esds) {
  let p = esds.dataStart + 4; // version + flags
  const end = esds.end;
  const readLen = () => { let len = 0; for (let i = 0; i < 4; i++) { const b = view.getUint8(p++); len = (len << 7) | (b & 0x7f); if (!(b & 0x80)) break; } return len; };
  while (p < end) {
    const tag = view.getUint8(p++);
    const len = readLen();
    if (tag === 0x03) { p += 3; continue; }           // ES_Descriptor: id(2) + flags(1), then nested
    if (tag === 0x04) { p += 13; continue; }          // DecoderConfigDescriptor header, then nested
    if (tag === 0x05) {
      const b0 = view.getUint8(p), b1 = view.getUint8(p + 1);
      const objectType = b0 >> 3;
      const freqIndex = ((b0 & 0x07) << 1) | (b1 >> 7);
      const channels = (b1 >> 3) & 0x0f;
      return { objectType, freqIndex, channels };
    }
    p += len;
  }
  throw new Error("Hittade ingen AAC-konfiguration i filen");
}

/** Parses an MP4/M4A file's first audio track into AAC frame locations. */
export function parseM4a(buffer) {
  const view = new DataView(buffer);
  const top = readBoxes(view, 0, buffer.byteLength);
  const moov = top.find((b) => b.type === "moov");
  if (!moov) throw new Error("Filen saknar MP4-huvud (moov)");
  const traks = readBoxes(view, moov.dataStart, moov.end).filter((b) => b.type === "trak");
  for (const trak of traks) {
    const hdlr = path(view, trak, ["mdia", "hdlr"]);
    const handler = hdlr && String.fromCharCode(...new Uint8Array(buffer, hdlr.dataStart + 8, 4));
    if (handler !== "soun") continue;
    const mdhd = path(view, trak, ["mdia", "mdhd"]);
    const v1 = view.getUint8(mdhd.dataStart) === 1;
    const timescale = view.getUint32(mdhd.dataStart + (v1 ? 20 : 12));
    const stbl = path(view, trak, ["mdia", "minf", "stbl"]);
    const stsd = child(view, stbl, "stsd");
    const entry = readBoxes(view, stsd.dataStart + 8, stsd.end)[0];
    if (!entry || entry.type !== "mp4a") throw new Error(`Ljudformatet ${entry?.type || "okänt"} stöds inte, bara AAC`);
    const esds = readBoxes(view, entry.dataStart + 28, entry.end).find((b) => b.type === "esds");
    const asc = parseEsds(view, esds);

    const stsz = child(view, stbl, "stsz");
    const fixed = view.getUint32(stsz.dataStart + 4);
    const count = view.getUint32(stsz.dataStart + 8);
    const sizes = new Uint32Array(count);
    for (let i = 0; i < count; i++) sizes[i] = fixed || view.getUint32(stsz.dataStart + 12 + i * 4);

    const stco = child(view, stbl, "stco") || child(view, stbl, "co64");
    const is64 = stco.type === "co64";
    const nChunks = view.getUint32(stco.dataStart + 4);
    const chunkOffsets = [];
    for (let i = 0; i < nChunks; i++) {
      chunkOffsets.push(is64 ? Number(view.getBigUint64(stco.dataStart + 8 + i * 8)) : view.getUint32(stco.dataStart + 8 + i * 4));
    }
    const stsc = child(view, stbl, "stsc");
    const nStsc = view.getUint32(stsc.dataStart + 4);
    const runs = [];
    for (let i = 0; i < nStsc; i++) {
      const o = stsc.dataStart + 8 + i * 12;
      runs.push({ first: view.getUint32(o), perChunk: view.getUint32(o + 4) });
    }
    const offsets = new Float64Array(count);
    let s = 0;
    for (let c = 0; c < nChunks && s < count; c++) {
      let perChunk = runs[0].perChunk;
      for (const r of runs) if (c + 1 >= r.first) perChunk = r.perChunk;
      let off = chunkOffsets[c];
      for (let k = 0; k < perChunk && s < count; k++) { offsets[s] = off; off += sizes[s]; s++; }
    }
    const sampleRate = SAMPLE_RATES[asc.freqIndex] || timescale;
    return { asc, sizes, offsets, sampleRate, frameSeconds: 1024 / sampleRate, duration: (count * 1024) / sampleRate };
  }
  throw new Error("Hittade inget ljudspår i filen");
}

function adtsHeader(asc, frameLength) {
  const len = frameLength + 7;
  const profile = Math.max(asc.objectType - 1, 0) & 0x03; // AAC LC = 1
  const h = new Uint8Array(7);
  h[0] = 0xff;
  h[1] = 0xf1; // MPEG-4, layer 0, no CRC
  h[2] = (profile << 6) | (asc.freqIndex << 2) | ((asc.channels >> 2) & 0x01);
  h[3] = ((asc.channels & 0x03) << 6) | ((len >> 11) & 0x03);
  h[4] = (len >> 3) & 0xff;
  h[5] = ((len & 0x07) << 5) | 0x1f;
  h[6] = 0xfc;
  return h;
}

/**
 * Yields { index, start, end, bytes, mime } pieces of about `seconds` each.
 * `bytes` is a complete ADTS (.aac) file.
 */
export function* splitM4a(buffer, seconds = 180) {
  const t = parseM4a(buffer);
  const perPiece = Math.max(1, Math.round(seconds / t.frameSeconds));
  const src = new Uint8Array(buffer);
  for (let i = 0, index = 0; i < t.sizes.length; i += perPiece, index++) {
    const last = Math.min(i + perPiece, t.sizes.length);
    let total = 0;
    for (let k = i; k < last; k++) total += t.sizes[k] + 7;
    const out = new Uint8Array(total);
    let p = 0;
    for (let k = i; k < last; k++) {
      out.set(adtsHeader(t.asc, t.sizes[k]), p); p += 7;
      out.set(src.subarray(t.offsets[k], t.offsets[k] + t.sizes[k]), p); p += t.sizes[k];
    }
    yield { index, start: i * t.frameSeconds, end: last * t.frameSeconds, bytes: out, mime: "audio/aac", total: Math.ceil(t.sizes.length / perPiece) };
  }
}

export function m4aDuration(buffer) {
  return parseM4a(buffer).duration;
}

/** MP3: cut on frame-sync boundaries near every `bytesPer` bytes. */
export function* splitMp3(buffer, bytesPer = 1_500_000) {
  const src = new Uint8Array(buffer);
  const total = Math.ceil(src.length / bytesPer);
  let start = 0, index = 0;
  while (start < src.length) {
    let cut = Math.min(start + bytesPer, src.length);
    if (cut < src.length) {
      while (cut < src.length - 1 && !(src[cut] === 0xff && (src[cut + 1] & 0xe0) === 0xe0)) cut++;
    }
    yield { index, start: null, end: null, bytes: src.slice(start, cut), mime: "audio/mpeg", total };
    start = cut; index++;
  }
}

/** Decodes any piece the browser can play and returns 16 kHz mono WAV bytes. */
export async function toWav16k(bytes) {
  const Ctx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  const probe = new (window.AudioContext || window.webkitAudioContext)();
  const decoded = await probe.decodeAudioData(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
  probe.close?.();
  const frames = Math.ceil(decoded.duration * 16000);
  const off = new Ctx(1, frames, 16000);
  const node = off.createBufferSource();
  node.buffer = decoded;
  node.connect(off.destination);
  node.start();
  const rendered = await off.startRendering();
  return encodeWav(rendered.getChannelData(0), 16000);
}

export function encodeWav(samples, rate) {
  const out = new DataView(new ArrayBuffer(44 + samples.length * 2));
  const w = (o, s) => { for (let i = 0; i < s.length; i++) out.setUint8(o + i, s.charCodeAt(i)); };
  w(0, "RIFF"); out.setUint32(4, 36 + samples.length * 2, true); w(8, "WAVE");
  w(12, "fmt "); out.setUint32(16, 16, true); out.setUint16(20, 1, true); out.setUint16(22, 1, true);
  out.setUint32(24, rate, true); out.setUint32(28, rate * 2, true); out.setUint16(32, 2, true); out.setUint16(34, 16, true);
  w(36, "data"); out.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const v = Math.max(-1, Math.min(1, samples[i]));
    out.setInt16(44 + i * 2, v < 0 ? v * 0x8000 : v * 0x7fff, true);
  }
  return new Uint8Array(out.buffer);
}

/** WAV and other formats: decode the whole file once, then cut 16 kHz WAV pieces. */
export async function* splitDecoded(buffer, seconds = 120) {
  const wav = await toWav16k(new Uint8Array(buffer));
  const pcm = new Int16Array(wav.buffer, 44);
  const per = seconds * 16000;
  const total = Math.ceil(pcm.length / per);
  for (let i = 0, index = 0; i < pcm.length; i += per, index++) {
    const slice = pcm.subarray(i, Math.min(i + per, pcm.length));
    const f = new Float32Array(slice.length);
    for (let k = 0; k < slice.length; k++) f[k] = slice[k] / 0x8000;
    yield { index, start: i / 16000, end: (i + slice.length) / 16000, bytes: encodeWav(f, 16000), mime: "audio/wav", total };
  }
}
