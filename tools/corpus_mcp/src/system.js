// corpus_system: one call returns a whole system of the exe — its call tree from given roots, each
// function's code (decomp, or the native body behind a SecuROM slot), its console twins, its slot state,
// what the port implements (file:line), the documents that cite it, and how often it ran in a capture.
//
// Inputs, all under REPO_ROOT (a missing one is an error naming the command that makes it; only the
// capture is optional, and the packet says when there is none):
//   output/_ghidra_exports/<image>.functions.jsonl   the Ghidra export (callees, decomp, thunks)
//   output/_ghidra_exports/<image>.annotate.jsonl    names and match-graph translations (exemap annotate)
//   output/_exemap_exports/<image>.rtti.tsv          vtables: a `*0x…` callee that is a vtable slot
//   output/_exemap_exports/<image>.slot_census.tsv   mercs2_probe slot-census
//   output/_exemap_exports/<image>.port_index.tsv    exemap port-index
//   a hits.tsv (piece 4's capture), given by path or found as the newest under a scene's runs
//   the exe (CORPUS_EXE; default game-files/canonical/dumps/mercs2_unpacked.exe), read for the data
//     constants a decomp names (DAT_… / _DAT_…): its PE section table is parsed here, in Node
// The native body behind a slot is disassembled with `mercs2_probe dump-disasm` (MERCS2_PROBE).
// A root's section lists its callers (the export's `callers`) and, per caller, the decomp lines
// around each call to the root, so a reader sees the condition the root runs under.

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { REPO_ROOT, GHIDRA_EXPORTS } from './config.js';

const EXEMAP_EXPORTS = process.env.CORPUS_EXEMAP_EXPORTS || 'output/_exemap_exports';
const RIG_RUNS = process.env.CORPUS_RIG_RUNS || 'harness-scratch/retail-oracle/runs';
const PACKETS_DIR = process.env.CORPUS_PACKETS_DIR || 'handoff/parity/packets';
const HANDOFF_DIR = process.env.CORPUS_HANDOFF_DIR || 'handoff';
const EXE = process.env.CORPUS_EXE || 'game-files/canonical/dumps/mercs2_unpacked.exe';
/** Lines of a caller's decomp shown above a call: a few, or up to the header of the block that holds it. */
const CALLER_LINES_BEFORE = 6;
const CALLER_HEADER_REACH = 40;
/** The image's address range: calls a body makes outside it (into a DLL) are not walked. */
const IN_IMAGE = (a) => a >= 0x00400000 && a < 0x03200000;

const hex = (n) => `0x${n.toString(16).padStart(8, '0')}`;
/** An f32 as a reader sees it: 2.0 stays "2.0", 0.5 "0.5", and a non-integer keeps its full value. */
export const fmtF32 = (v) => (Number.isInteger(v) ? v.toFixed(1) : String(v));
const num = (s) => {
  const v = Number.parseInt(String(s).replace(/^(?:0x|FUN_)/i, '').replace(/_/g, ''), 16);
  if (!Number.isFinite(v)) throw new Error(`${JSON.stringify(s)} is not a hex address`);
  return v;
};

function need(file, makeWith) {
  if (!fs.existsSync(file)) throw new Error(`${file} does not exist — make it with: ${makeWith}`);
  return fs.readFileSync(file, 'utf8');
}

function callersOf(o, where) {
  if (!Array.isArray(o.callers)) throw new Error(`${where}: callers is not an array: re-run scripts/ghidra_export_functions.sh`);
  return o.callers.map((c) => ({ site: num(c.site), function: c.function ? num(c.function) : null }));
}

/** The functions export: va -> {name, size, thunk, thunkTarget, callees (numbers), indirect ('*0x…'), decomp, callers}. */
export function parseExport(text, what) {
  const fns = new Map();
  let ended = false;
  for (const [i, line] of text.split('\n').entries()) {
    if (!line) continue;
    let o;
    try { o = JSON.parse(line); } catch (e) { throw new Error(`${what} line ${i + 1}: ${e.message}`); }
    if (o.kind === 'end') ended = true;
    if (o.kind !== 'function') continue;
    const callees = [];
    const indirect = [];
    let unresolved = 0;
    for (const c of o.callees) {
      if (/^0x[0-9a-f]{8}$/.test(c)) callees.push(num(c));
      else if (/^\*0x[0-9a-f]+$/.test(c)) indirect.push(num(c.slice(1)));
      else if (c === '?' || c.startsWith('*stack:')) unresolved++;
    }
    fns.set(num(o.va), {
      name: o.name, size: o.size, thunk: o.thunk, block: o.block, unresolved,
      thunkTarget: o.thunk_target && o.thunk_target.startsWith('0x') ? num(o.thunk_target) : null,
      callees, indirect, decomp: o.decomp ?? '', decompError: o.decomp_error,
      // {site, function}: the call instruction's va and the calling function's va (null: no function holds it).
      callers: callersOf(o, `${what} line ${i + 1}`),
    });
  }
  if (!ended) throw new Error(`${what}: no end record; the export is truncated`);
  return fns;
}

/** annotate.jsonl: va -> {names: [{name, source}], translations: [{image, va, direct}]}. */
export function parseAnnotate(text) {
  const out = new Map();
  for (const line of text.split('\n')) {
    if (!line) continue;
    const o = JSON.parse(line);
    if (!o.va) continue;
    out.set(num(o.va), { names: o.names ?? [], translations: o.translations ?? [] });
  }
  return out;
}

/** rtti.tsv: the address of each vtable slot -> {cls, fn}. */
export function parseRtti(text) {
  const out = new Map();
  const [head, ...rows] = text.split('\n').filter(Boolean);
  const cols = head.split('\t');
  const at = (n) => { const i = cols.indexOf(n); if (i < 0) throw new Error(`rtti.tsv has no column ${n}`); return i; };
  const [cv, cs, cf, cc] = [at('vtable'), at('slot'), at('function'), at('class')];
  for (const r of rows) {
    const c = r.split('\t');
    if (!c[cf] || !c[cf].startsWith('0x')) continue;
    out.set(num(c[cv]) + 4 * Number(c[cs]), { cls: c[cc], fn: num(c[cf]) });
  }
  return out;
}

/** port_index.tsv: function va -> rows {va, kind, crate, site, item}; and its `#` header. */
export function parsePortIndex(text) {
  const byFn = new Map();
  let header = '';
  for (const line of text.split('\n')) {
    if (!line) continue;
    if (line.startsWith('#')) { header = line.slice(2); continue; }
    if (line.startsWith('va\t')) continue;
    const [va, fn, , kind, crate, site, item] = line.split('\t');
    // A `data` row (no function of the export holds it) is keyed by its own address: Ghidra made no
    // function at some code the port cites (action-table targets such as 0x5511C0, 0x548F70).
    const k = num(fn === '-' ? va : fn);
    (byFn.get(k) ?? byFn.set(k, []).get(k)).push({ va: num(va), kind, crate, site, item });
  }
  return { header, byFn };
}

/** What the port does with a function, from its port-index rows. */
export function portStatus(rows) {
  if (!rows || !rows.length) return 'none';
  const kinds = new Set(rows.map((r) => r.kind));
  if (kinds.has('stand-in')) return 'stand-in';
  if (kinds.has('cites') && kinds.has('unported')) return 'partial';
  if (kinds.has('unported')) return 'unported';
  if (kinds.has('cites')) return 'cited';
  return 'named-in-code';
}

/** slot_census.tsv: thunk va -> {slot, init, census, head, prologue (bytes of frame setup before the
 *  jump; 0 for a bare thunk), natives: [{addr, dumps: [label]}]}; dump label -> path.
 *  The fixed columns are thunk name slot init census head prologue; the dump columns follow. */
export function parseCensus(text) {
  const thunks = new Map();
  const dumps = new Map();
  let labels = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    const m = /^# dump \d+ (\S+) (.+)$/.exec(line);
    if (m) { dumps.set(m[1], m[2]); continue; }
    if (line.startsWith('#')) continue;
    const c = line.split('\t');
    if (c[0] === 'thunk') {
      if (c[5] !== 'head' || c[6] !== 'prologue') {
        throw new Error(`slot census header has ${c.slice(5, 7).join(', ')} where head, prologue belongs: re-run mercs2_probe slot-census`);
      }
      labels = c.slice(7);
      continue;
    }
    const prologue = Number(c[6]);
    if (!Number.isInteger(prologue) || prologue < 0) throw new Error(`slot census row ${c[0]}: prologue ${JSON.stringify(c[6])} is not a byte count`);
    const natives = new Map();
    c.slice(7).forEach((w, i) => {
      const n = /^native (0x[0-9A-Fa-f]{8})$/.exec(w);
      if (n) (natives.get(n[1]) ?? natives.set(n[1], []).get(n[1])).push(labels[i]);
    });
    thunks.set(num(c[0]), {
      slot: num(c[2]), init: num(c[3]), census: c[4], head: c[5], prologue,
      natives: [...natives].map(([addr, ds]) => ({ addr: num(addr), dumps: ds })),
    });
  }
  return { thunks, dumps };
}

/** hits.tsv of a capture: va -> its row as an object of the header's columns. */
export function parseHits(text) {
  const [head, ...rows] = text.split('\n').filter((l) => l && !l.startsWith('#'));
  if (!head) return new Map();
  const cols = head.split('\t');
  if (cols[0] !== 'va') throw new Error(`hits.tsv header starts ${cols[0]}, not va`);
  const out = new Map();
  for (const r of rows) {
    const c = r.split('\t');
    out.set(num(c[0]), Object.fromEntries(cols.map((k, i) => [k, c[i]])));
  }
  return out;
}

/** The calls a dump-disasm listing makes: `call 0x…`, folded `(call 0x…`, and slot jumps `-> 0x…`. */
export function listingCallees(listing) {
  const out = new Set();
  for (const m of listing.matchAll(/(?:^\s+[0-9a-f]+: call 0x([0-9a-f]+)|\(call 0x([0-9a-f]+)|-> 0x([0-9a-f]+))/gm)) {
    out.add(num(m[1] ?? m[2] ?? m[3]));
  }
  return [...out];
}

/** The constants a PE image holds, read by virtual address: its section table (the image base, each section's
 *  VirtualAddress, VirtualSize, PointerToRawData, SizeOfRawData). `buf` is the exe's bytes. 32-bit PE only. */
export function parsePe(buf, what) {
  const fail = (m) => { throw new Error(`${what}: ${m}`); };
  if (buf.length < 0x40 || buf.readUInt16LE(0) !== 0x5a4d) fail('not an MZ image');
  const pe = buf.readUInt32LE(0x3c);
  if (pe + 24 > buf.length || buf.toString('latin1', pe, pe + 4) !== 'PE\0\0') fail('no PE signature at e_lfanew');
  const count = buf.readUInt16LE(pe + 6);
  const optSize = buf.readUInt16LE(pe + 20);
  const opt = pe + 24;
  if (buf.readUInt16LE(opt) !== 0x10b) fail(`optional header magic 0x${buf.readUInt16LE(opt).toString(16)} is not PE32`);
  const imageBase = buf.readUInt32LE(opt + 28);
  const sections = [];
  for (let i = 0; i < count; i++) {
    const s = opt + optSize + i * 40;
    if (s + 40 > buf.length) fail(`section table runs past the end of the file`);
    sections.push({
      name: buf.toString('latin1', s, s + 8).replace(/\0.*$/, ''),
      va: imageBase + buf.readUInt32LE(s + 12),
      vsize: buf.readUInt32LE(s + 8),
      rawSize: buf.readUInt32LE(s + 16),
      rawPtr: buf.readUInt32LE(s + 20),
    });
  }
  return { imageBase, sections };
}

/** A dword at `addr` in the image: its u32, its f32, and its section. A `.bss`-style tail (in VirtualSize
 *  but past the section's file bytes) has no bytes in the file: `inFile: false`. An address in no section is
 *  `section: null`. */
export function readConstant(buf, pe, addr) {
  const s = pe.sections.find((x) => addr >= x.va && addr < x.va + x.vsize);
  if (!s) return { va: addr, section: null };
  const off = addr - s.va;
  if (off + 4 > s.rawSize) return { va: addr, section: s.name, inFile: false };
  const at = s.rawPtr + off;
  if (at + 4 > buf.length) throw new Error(`section ${s.name}: file offset 0x${at.toString(16)} is past the end of the exe`);
  return { va: addr, section: s.name, inFile: true, u32: buf.readUInt32LE(at), f32: buf.readFloatLE(at) };
}

/** The data addresses a decomp names (`DAT_00b92874`, `_DAT_00bbb99c`), each once, in order. */
export function dataRefs(decomp) {
  const out = new Set();
  for (const m of decomp.matchAll(/\b_?DAT_([0-9a-fA-F]{8})\b/g)) out.add(num(m[1]));
  return [...out];
}

/** Each call to one of `names` in a decomp, as the lines that show its enclosing condition: the block
 *  header that holds the call (found by walking back over braces, within CALLER_HEADER_REACH lines), a few
 *  lines above it, and every line down to the call. Answers `[{line, text: [...]}]` (1-based line numbers). */
export function callSites(decomp, names) {
  const lines = decomp.split('\n');
  const re = new RegExp(`\\b(?:${names.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})\\s*\\(`);
  const out = [];
  lines.forEach((l, i) => {
    if (!re.test(l)) return;
    let header = -1;
    let depth = 0;
    for (let j = i - 1; j >= 0 && j >= i - CALLER_HEADER_REACH && header < 0; j--) {
      for (let k = lines[j].length - 1; k >= 0 && header < 0; k--) {
        if (lines[j][k] === '}') depth++;
        else if (lines[j][k] === '{') { if (depth === 0) header = j; else depth--; }
      }
    }
    const start = Math.max(0, Math.min(i - CALLER_LINES_BEFORE, header >= 0 ? header - 3 : i));
    out.push({ line: i + 1, text: lines.slice(start, i + 1).map((t, k) => `${start + k + 1}: ${t}`) });
  });
  return out;
}

/** Walk callees from the roots: direct calls, `*0x…` vtable slots, and the native bodies of slot thunks
 *  (whose own calls come from `bodyCallees(addr)`). Answers the nodes in walk order, the edges, and whether
 *  the node cap stopped it (`capped`) and how many distinct callees it left out (`dropped`). */
export function walk({ fns, roots, depth = Infinity, maxNodes = 400, rtti = new Map(), census = new Map(), bodyCallees = () => [] }) {
  const nodes = new Map();
  const edges = [];
  const queue = [];
  const dropped = new Set();
  const add = (va, dist, via) => {
    if (nodes.has(va)) return;
    if (nodes.size >= maxNodes) { nodes.capped = true; dropped.add(va); return; }
    nodes.set(va, { va, dist, via });
    queue.push(va);
  };
  for (const r of roots) {
    if (!fns.has(r) && !IN_IMAGE(r)) throw new Error(`${hex(r)} is neither a function of the export nor in the image`);
    add(r, 0, 'root');
  }
  while (queue.length) {
    const va = queue.shift();
    const n = nodes.get(va);
    if (n.dist >= depth) continue;
    const f = fns.get(va);
    // SecuROM's own code (Stext, .securom: the VM, its dispatcher 0x2A30000) is a leaf: its calls are not the game's.
    if (f && f.block !== '.text') continue;
    const next = [];
    if (f) {
      for (const c of f.callees) next.push([c, 'call']);
      for (const s of f.indirect) { const v = rtti.get(s); if (v) next.push([v.fn, `vtable ${v.cls} slot ${hex(s)}`]); }
      const slot = census.get(va);
      if (slot) for (const b of slot.natives) next.push([b.addr, `slot ${hex(slot.slot)} body`]);
    } else {
      for (const c of bodyCallees(va)) next.push([c, 'call from body']);
    }
    for (const [c, via] of next) { edges.push([va, c, via]); add(c, n.dist + 1, via); }
  }
  return { nodes: [...nodes.values()], edges, capped: Boolean(nodes.capped), dropped: dropped.size };
}

/** Which documents cite each address: one scan of the index's non-ghidra rows. */
async function mentionPaths(addrs) {
  const { openTable } = await import('./db.js');
  const table = await openTable();
  if (!table) throw new Error('corpus table does not exist yet — run the ingester first (npm run ingest in tools/corpus_mcp)');
  const want = new Set(addrs.map((a) => a.toString(16).padStart(8, '0')));
  const rows = await table.query().where(`source != 'ghidra' AND addrs != ''`).select(['addrs', 'path', 'source']).toArray();
  const out = new Map();
  for (const r of rows) {
    for (const a of r.addrs.split(' ')) {
      if (!want.has(a)) continue;
      const set = out.get(a) ?? out.set(a, new Map()).get(a);
      set.set(r.path, r.source);
    }
  }
  return out;
}

/** The handovers and notes under HANDOFF_DIR (not a corpus source): every `.md` there, read directly, and
 *  the addresses it names -> its path. */
export function handoffMentions(root, addrs, extract, skip = null) {
  const want = new Set(addrs.map((a) => a.toString(16).padStart(8, '0')));
  const out = new Map();
  if (!fs.existsSync(root)) throw new Error(`${root} does not exist (CORPUS_HANDOFF_DIR)`);
  const walkDir = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { if (p !== skip) walkDir(p); }
      else if (e.name.endsWith('.md')) {
        for (const a of extract(fs.readFileSync(p, 'utf8')).split(' ')) {
          if (!want.has(a)) continue;
          (out.get(a) ?? out.set(a, new Map()).get(a)).set(path.relative(path.dirname(root), p), 'handoff');
        }
      }
    }
  };
  walkDir(root);
  return out;
}

function newestHits(scene) {
  const dir = path.join(REPO_ROOT, RIG_RUNS, scene);
  if (!fs.existsSync(dir)) throw new Error(`no runs of scene ${scene} at ${dir}`);
  const runs = fs.readdirSync(dir).filter((d) => fs.existsSync(path.join(dir, d, 'original', 'hits.tsv'))).sort();
  if (!runs.length) return null;
  return path.join(dir, runs.at(-1), 'original', 'hits.tsv');
}

/** The packet: load everything, walk, join. `disasm(dump, addr)` lists a native body (default: mercs2_probe). */
export async function system({ image, roots, depth, maxNodes = 400, name, hits, scene, decompDepth, write = true, mentions = mentionPaths, disasm } = {}) {
  if (!image) throw new Error('`image` is required (an images.tsv image_id, e.g. pc-v10)');
  if (!roots?.length) throw new Error('`roots` needs at least one function address');
  const at = (...p) => path.join(REPO_ROOT, ...p);
  const exportFile = at(GHIDRA_EXPORTS, `${image}.functions.jsonl`);
  const fns = parseExport(need(exportFile, `scripts/ghidra_export_functions.sh ${image}`), exportFile);
  const ann = parseAnnotate(need(at(GHIDRA_EXPORTS, `${image}.annotate.jsonl`), `exemap annotate ${image}`));
  const rtti = parseRtti(need(at(EXEMAP_EXPORTS, `${image}.rtti.tsv`), `exemap rtti <image> --out ${image}.rtti.tsv`));
  const censusFile = at(EXEMAP_EXPORTS, `${image}.slot_census.tsv`);
  const census = parseCensus(need(censusFile, `mercs2_probe slot-census --functions … --image … --out ${censusFile} <dumps>`));
  const portFile = at(EXEMAP_EXPORTS, `${image}.port_index.tsv`);
  const port = parsePortIndex(need(portFile, `exemap port-index --crates <game tree>/crates --functions … --image … --out ${portFile}`));
  let hitsFile = hits ?? (scene ? newestHits(scene) : null);
  const hitRows = hitsFile ? parseHits(need(hitsFile, 'a scene with a hits line')) : null;

  const runDisasm = disasm ?? ((dump, addr) => {
    const probe = process.env.MERCS2_PROBE;
    if (!probe) throw new Error(`a native slot body (${hex(addr)}) is in the system: set MERCS2_PROBE to a mercs2_probe binary for dump-disasm`);
    return execFileSync(probe, ['dump-disasm', path.resolve(REPO_ROOT, dump), hex(addr), '--functions', exportFile, '--blocks', '40'], { encoding: 'utf8', maxBuffer: 64 << 20 });
  });
  // The exe, read only when a decomp names a data constant (a packet with none needs no exe).
  const exeFile = at(EXE);
  let exe = null;
  const exeImage = () => {
    if (!exe) {
      if (!fs.existsSync(exeFile)) throw new Error(`${exeFile} does not exist: a decomp names data constants, which are read from the exe (set CORPUS_EXE to the retail PC exe)`);
      const buf = fs.readFileSync(exeFile);
      exe = { buf, pe: parsePe(buf, exeFile) };
    }
    return exe;
  };
  const constantsOf = (decomp) => {
    const refs = dataRefs(decomp);
    if (!refs.length) return [];
    const e = exeImage();
    return refs.map((a) => readConstant(e.buf, e.pe, a));
  };
  const bodies = new Map();
  // Code with no function in the export: a slot's native body (from a dump that holds it), or a root or
  // callee Ghidra never made a function (read from the census's first dump: every dump is v1.0 code).
  const body = (addr) => {
    if (bodies.has(addr)) return bodies.get(addr);
    const owner = [...census.thunks.values()].map((t) => t.natives.find((n) => n.addr === addr)).find(Boolean);
    const label = owner ? owner.dumps[0] : census.dumps.keys().next().value;
    const dump = census.dumps.get(label);
    if (!dump) throw new Error(`no dump to read ${hex(addr)} from: the slot census lists ${owner ? `${label} with no path` : 'no dump'}`);
    const listing = runDisasm(dump, addr);
    const v = { dump: label, notInExport: !owner, listing, callees: listingCallees(listing).filter((c) => c !== addr && IN_IMAGE(c)) };
    bodies.set(addr, v);
    return v;
  };

  // A root's own instructions (the decomp drops what the arguments of a call are built from).
  const rootCode = (addr) => {
    const label = census.dumps.keys().next().value;
    if (!label) throw new Error(`no dump to disassemble root ${hex(addr)} from: the slot census lists no dump`);
    return { dump: label, listing: runDisasm(census.dumps.get(label), addr) };
  };
  const rootVas = roots.map(num);
  const w = walk({ fns, roots: rootVas, depth: depth ?? Infinity, maxNodes, rtti, census: census.thunks, bodyCallees: (a) => body(a)?.callees ?? [] });
  const vas = w.nodes.map((n) => n.va);
  const cites = await mentions(vas);
  const { extractAddrs } = await import('./chunk.js');
  for (const [a, paths] of handoffMentions(at(HANDOFF_DIR), vas, extractAddrs, at(PACKETS_DIR))) {
    const m = cites.get(a) ?? cites.set(a, new Map()).get(a);
    for (const [p, s] of paths) m.set(p, s);
  }
  // A caller of a root: the decomp lines that call the root in it (by the root's name or its FUN_ spelling).
  const callerOf = (root, rootFn, c) => {
    const cf = c.function === null ? null : fns.get(c.function);
    const base = { site: hex(c.site), function: c.function === null ? null : hex(c.function), name: cf?.name ?? null };
    if (c.function === null) return { ...base, note: 'no function of the export holds the call site' };
    if (!cf) return { ...base, note: `the caller ${hex(c.function)} is not in the export` };
    if (!cf.decomp) return { ...base, note: `the caller has no decomp (${cf.decompError ?? 'none recorded'})` };
    const names = [...new Set([rootFn.name, `FUN_${root.toString(16).padStart(8, '0')}`])];
    const sites = callSites(cf.decomp, names);
    if (!sites.length) return { ...base, note: `no line of the caller's decomp names ${names.join(' / ')}: the call is in its instructions only` };
    return { ...base, sites };
  };
  const decompMax = decompDepth ?? depth ?? Infinity;
  const items = w.nodes.map((n) => {
    const f = fns.get(n.va);
    const a = ann.get(n.va);
    const slot = census.thunks.get(n.va);
    const rows = port.byFn.get(n.va) ?? [];
    const docs = cites.get(n.va.toString(16).padStart(8, '0'));
    const showDecomp = Boolean(f) && n.dist <= decompMax;
    return {
      va: hex(n.va), dist: n.dist, via: n.via,
      kind: f ? (f.block !== '.text' ? `SecuROM (${f.block}), not walked` : slot ? (slot.prologue > 0 ? 'slot behind prologue' : 'slot thunk') : 'function') : body(n.va).notInExport ? 'not in the export' : 'slot body',
      names: a ? [...new Set(a.names.map((x) => x.name))] : f ? [f.name] : [],
      size: f?.size ?? null,
      callees: f ? f.callees.length : body(n.va)?.callees.length ?? 0,
      // Calls the walk cannot follow: Ghidra's `?` and `*stack:` callees and `*0x…` slots no vtable explains.
      unresolved: f ? f.unresolved + f.indirect.filter((s) => !rtti.has(s)).length : 0,
      twins: (a?.translations ?? []).filter((t) => !t.image.startsWith('pc-')).map((t) => `${t.image} ${t.va}${t.direct ? '' : ' (indirect)'}`),
      slot: slot ? { slot: hex(slot.slot), image_word: hex(slot.init), census: slot.census, head: slot.head, prologue: slot.prologue } : null,
      port: { status: portStatus(rows), sites: rows.map((r) => `${r.kind} ${r.crate}/${r.site.replace(/^[^/]+\//, '')}${r.item ? ` ${r.item}` : ''}`) },
      docs: docs ? [...docs].map(([p, s]) => `${s} ${p}`) : [],
      hits: hitRows ? (hitRows.get(n.va) ?? null) : undefined,
      decomp: showDecomp ? f.decomp : null,
      // The data constants the shown decomp names (u32, f32, section), read from the exe.
      constants: showDecomp ? constantsOf(f.decomp) : [],
      // A root's callers: null for a root the export has no function for (no callers are listed).
      callers: f && n.dist === 0 ? f.callers.map((c) => callerOf(n.va, f, c)) : null,
      body: !f ? body(n.va) : null,
      code: f && n.dist === 0 ? rootCode(n.va) : null,
    };
  });
  const count = (s) => items.filter((i) => i.port.status === s).length;
  const totals = {
    functions: items.length, capped: w.capped, dropped: w.dropped,
    prologueSlots: items.filter((i) => i.slot?.prologue > 0).length,
    unresolvedCalls: items.reduce((s, i) => s + i.unresolved, 0),
    cited: count('cited'), partial: count('partial'), unported: count('unported'), standIn: count('stand-in'),
    namedInCode: count('named-in-code'), none: count('none'),
    slotThunks: items.filter((i) => i.slot).length,
    nativeSlots: items.filter((i) => i.slot?.census.startsWith('native')).length,
    unread: items.filter((i) => i.slot && !i.slot.census.startsWith('native')).length,
  };
  const packet = {
    name: name ?? roots.join('_'), image, roots: rootVas.map(hex), depth: depth ?? 'full', totals,
    sources: { export: path.relative(REPO_ROOT, exportFile), census: path.relative(REPO_ROOT, censusFile), portIndex: `${path.relative(REPO_ROOT, portFile)} (${port.header})`, hits: hitsFile ? path.relative(REPO_ROOT, hitsFile) : null, exe: exe ? path.relative(REPO_ROOT, exeFile) : null },
    items,
  };
  if (write) {
    const out = at(PACKETS_DIR, `${packet.name}.md`);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, renderMarkdown(packet));
    packet.written = path.relative(REPO_ROOT, out);
  }
  return packet;
}

/** The packet as the file a job brief points at. */
export function renderMarkdown(p) {
  const t = p.totals;
  const L = [];
  L.push(`# Packet: ${p.name} (${p.image})`, '');
  L.push(`Roots: ${p.roots.join(', ')}. Depth: ${p.depth}. Made by corpus_system from:`);
  const absent = { hits: 'none (no capture: run counts are not known)', exe: 'not read (no decomp names a data constant)' };
  for (const [k, v] of Object.entries(p.sources)) L.push(`- ${k}: ${v ?? absent[k] ?? 'none'}`);
  L.push('', `## Totals`, '');
  L.push(`${t.functions} functions${t.capped ? ` (CAPPED: the walk stopped at the node limit; ${t.dropped} distinct callees were left out, not walked)` : ''}: cited by the port ${t.cited}, partial (cited and unported) ${t.partial}, unported ${t.unported}, stand-in ${t.standIn}, named in code only ${t.namedInCode}, not in the port ${t.none}. "cited" means a comment of the port names the function; it is not proof the port implements all of it.`);
  L.push(`Slot thunks ${t.slotThunks} (${t.prologueSlots} behind a frame-setup prologue): ${t.nativeSlots} with a native body in some dump, ${t.unread} stub in every dump (unread).`);
  if (t.dropped) L.push(`The walk left out ${t.dropped} distinct callees past the node limit: those are not in this packet.`);
  L.push(`Calls the walk could not follow (register-relative virtual calls, \`?\`): ${t.unresolvedCalls}; the closure is the reachable part through direct calls, rtti slots and slot bodies only.`, '');
  L.push('Read this table first; each function has its own section below.', '');
  L.push('## Functions', '');
  L.push('| va | dist | kind | names | size | port | unfollowed calls | twins | runs |', '|---|---|---|---|---|---|---|---|---|');
  for (const i of p.items) {
    // null: the capture did not hook it (not counted), unlike a hooked function with 0 calls.
    const runs = i.hits === undefined ? '' : i.hits === null ? 'not in the capture' : (i.hits.calls ?? JSON.stringify(i.hits));
    L.push(`| ${i.va} | ${i.dist} | ${i.kind}${i.slot ? `: ${i.slot.census} (${i.slot.head.split(' ')[0]})` : ''} | ${i.names.join(' / ')} | ${i.size ?? ''} | ${i.port.status} | ${i.unresolved || ''} | ${i.twins.join('; ')} | ${runs} |`);
  }
  L.push('');
  for (const i of p.items) {
    L.push(`## ${i.va} ${i.names[0] ?? ''}`, '');
    L.push(`- reached by: ${i.via} (distance ${i.dist}); callees ${i.callees}`);
    if (i.slot) L.push(`- slot ${i.slot.slot}, image word ${i.slot.image_word}: ${i.slot.census}; body head: ${i.slot.head}${i.slot.prologue ? `. Behind a ${i.slot.prologue}-byte prologue: this function's own frame setup runs first, and the body continues that frame` : ''}`);
    L.push(`- port: ${i.port.status}${i.port.sites.length ? '' : ' (no site names it)'}`);
    for (const s of i.port.sites) L.push(`  - ${s}`);
    if (i.twins.length) L.push(`- console twins: ${i.twins.join('; ')}`);
    if (i.callers) {
      L.push(`- callers (${i.callers.length}), with the decomp lines that call this function in each:`);
      for (const c of i.callers) {
        L.push(`  - from ${c.function ? `${c.function}${c.name ? ` ${c.name}` : ''}` : 'no function'}, call site ${c.site}${c.note ? `: ${c.note}` : ''}`);
        for (const s of c.sites ?? []) L.push('', '```c', ...s.text, '```', '');
      }
    }
    if (i.docs.length) { L.push('- cited in:'); for (const d of i.docs) L.push(`  - ${d}`); }
    if (i.hits) L.push(`- capture: ${Object.entries(i.hits).map(([k, v]) => `${k} ${v}`).join(', ')}`);
    if (i.constants.length) {
      L.push('', "- data constants the decomp names (from the exe's bytes; .data holds the file's initial value):");
      for (const k of i.constants) {
        const v = k.inFile === undefined ? 'not in any section' : k.inFile ? `u32 ${hex(k.u32)}, f32 ${fmtF32(k.f32)}` : 'not in the file (past the section\'s file bytes)';
        L.push(`  - ${hex(k.va)} ${k.section ?? 'no section'}: ${v}`);
      }
    }
    if (i.decomp) L.push('', '```c', i.decomp.trim(), '```');
    if (i.code) L.push('', `Instructions from dump ${i.code.dump}:`, '', '```', i.code.listing.trim(), '```');
    if (i.body) L.push('', `${i.body.notInExport ? 'Code (no function in the export) from' : 'Native body from'} dump ${i.body.dump}:`, '', '```', i.body.listing.trim(), '```');
    L.push('');
  }
  return L.join('\n');
}
