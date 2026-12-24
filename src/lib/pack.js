// Packs a plain record (objects, arrays, numbers, typed arrays) into one small
// block of bytes for keeping on the device, and back again exactly.

const TYPES = { Uint8Array, Uint8ClampedArray, Int8Array, Uint16Array, Int16Array, Uint32Array, Int32Array, Float32Array, Float64Array };
const isInt = (v) => Number.isInteger(v) && v >= -1e9 && v <= 1e9 && !Object.is(v, -0);

function toBytes(value) {
  const bins = [];
  let at = 0;
  const add = (a) => {
    const o = at;
    bins.push([o, new Uint8Array(a.buffer, a.byteOffset, a.byteLength)]);
    at += (a.byteLength + 7) & ~7;
    return o;
  };
  const walk = (v) => {
    if (typeof v === 'number') return Number.isFinite(v) && !Object.is(v, -0) ? v : { $n: Object.is(v, -0) ? '-0' : String(v) };
    if (v === undefined) return { $n: 'undefined' };
    if (v === null || typeof v !== 'object') return v;
    if (ArrayBuffer.isView(v)) return { $t: v.constructor.name, o: add(v), n: v.length };
    if (Array.isArray(v)) {
      if (v.length > 12 && v.every(isInt)) {
        // lists of pixels run in order: the steps between them pack far better
        const d = new Int32Array(v.length);
        for (let i = 0, p = 0; i < v.length; i++) { d[i] = v[i] - p; p = v[i]; }
        return { $d: add(d), n: v.length };
      }
      return v.map(walk);
    }
    const out = {};
    for (const k of Object.keys(v)) out[k] = walk(v[k]);
    return out;
  };
  const json = new TextEncoder().encode(JSON.stringify(walk(value)));
  const start = (8 + json.length + 7) & ~7;
  const all = new Uint8Array(start + at);
  new Uint32Array(all.buffer, 0, 2).set([json.length, start]);
  all.set(json, 8);
  for (const [o, b] of bins) all.set(b, start + o);
  return all;
}

function fromBytes(all) {
  const buf = all.byteOffset ? all.slice().buffer : all.buffer;
  const [len, start] = new Uint32Array(buf, 0, 2);
  const back = (v) => {
    if (v === null || typeof v !== 'object') return v;
    if (Array.isArray(v)) return v.map(back);
    if (v.$n !== undefined) return v.$n === 'undefined' ? undefined : Number(v.$n);
    if (v.$t) return new TYPES[v.$t](buf, start + v.o, v.n).slice();
    if (v.$d !== undefined) {
      const d = new Int32Array(buf, start + v.$d, v.n), out = new Array(v.n);
      for (let i = 0, p = 0; i < v.n; i++) out[i] = p += d[i];
      return out;
    }
    const out = {};
    for (const k of Object.keys(v)) out[k] = back(v[k]);
    return out;
  };
  return back(JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 8, len))));
}

const through = async (bytes, stream) => new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer());

/** { z, size }: the record's bytes, squeezed (as they are on iPads too old for that). The record is read right away. */
export async function pack(value) {
  const all = toBytes(value);
  return { z: typeof CompressionStream === 'undefined' ? all : await through(all, new CompressionStream('deflate')), size: all.byteLength };
}

export async function unpack({ z, size }) {
  const all = z.byteLength === size ? z : await through(z, new DecompressionStream('deflate'));
  if (all.byteLength !== size) throw new Error('Kept page is damaged');
  return fromBytes(all);
}
