// 旧格式样本构造器：按各解码器的读取语义手工构造 24/32-bit BMP
import {
  deriveEncKey,
  aesEncrypt,
  F2P1,
  F2P2,
  F2P3,
  F2P4,
  F2P5,
} from "../../src/lib/f2p-core.js";

const te = new TextEncoder();

function u32be(n) {
  return [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
}
function u64be(n) {
  const hi = Math.floor(n / 0x100000000);
  const lo = n >>> 0;
  return [...u32be(hi), ...u32be(lo)];
}
function u16be(n) {
  return [(n >>> 8) & 0xff, n & 0xff];
}

/** 按 chMap 写入逻辑字节；chMap 为 null 时按原生顺序 */
export function writeBmp(w, h, bpp, logical, chMap) {
  const bps = bpp / 8;
  const st = w * bps;
  const rp = bpp === 32 ? 0 : (4 - (st % 4)) % 4;
  const rb = st + rp;
  const pds = rb * h;
  const buf = new Uint8Array(54 + pds);
  const v = new DataView(buf.buffer);
  v.setUint8(0, 0x42);
  v.setUint8(1, 0x4d);
  v.setUint32(2, 54 + pds, true);
  v.setUint32(10, 54, true);
  v.setUint32(14, 40, true);
  v.setInt32(18, w, true);
  v.setInt32(22, -h, true);
  v.setUint16(26, 1, true);
  v.setUint16(28, bpp, true);
  v.setUint32(34, pds, true);

  for (let i = 0; i < logical.length; i++) {
    const pxIdx = Math.floor(i / bps);
    const row = Math.floor(pxIdx / w);
    const pInRow = pxIdx % w;
    const chOff = chMap ? chMap[i % bps] : i % bps;
    buf[54 + row * rb + pInRow * bps + chOff] = logical[i];
  }
  return new Blob([buf]);
}

function pickSize(logicalLen, bpp) {
  const bps = bpp / 8;
  let w = Math.max(1, Math.ceil(Math.sqrt(Math.ceil(logicalLen / bps))));
  let h = Math.max(1, Math.ceil(logicalLen / (w * bps)));
  // 留一点余量，确保全部逻辑字节落在像素区内
  while (w * bps * h < logicalLen) h++;
  return { w, h };
}

async function magicBlock(version, key, salt, bits) {
  const plain = new Uint8Array([0x46, 0x32, 0x50, 0x30 + version]);
  const ctr = bits === 128 ? new Uint8Array(16) : salt.subarray(0, 12);
  return aesEncrypt(plain, key, ctr, 0, bits);
}

/**
 * 构造旧格式样本
 * @param {1|2|3|4|5} version
 * @param {{name:string,data:Uint8Array}[]} files
 * @param {string} password
 * @param {{nameEnc?:boolean}} opts
 */
export async function buildLegacy(version, files, password, opts = {}) {
  const nameEnc = opts.nameEnc ?? true;
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iter = 10000;

  // F2P1：无加密
  if (version === 1) {
    let logical = [...u32be(F2P1), ...u32be(files.length)];
    for (const f of files) {
      const nb = [...te.encode(f.name)];
      logical.push(...u16be(nb.length), ...nb, ...u32be(f.data.length));
    }
    for (const f of files) logical.push(...f.data);
    const { w, h } = pickSize(logical.length, 24);
    return writeBmp(w, h, 24, logical, [2, 1, 0]);
  }

  const key = await deriveEncKey(password, salt, iter, true);
  const bpp = version === 2 ? 24 : 32;
  const chMap = version === 2 ? [2, 1, 0] : version === 3 ? [2, 1, 0, 3] : null;
  const bits = version === 5 ? 128 : 32;

  const encMagic = await magicBlock(version, key, salt, bits);
  let logical = [...u32be(version === 2 ? F2P2 : version === 3 ? F2P3 : version === 4 ? F2P4 : F2P5)];
  logical.push(...u32be(files.length));
  if (version === 2 || version === 3) logical.push(nameEnc ? 1 : 0);
  logical.push(...salt, ...u32be(iter), ...encMagic);

  const meta = [];
  for (const f of files) {
    const nb = te.encode(f.name);
    const useNameEnc = version === 4 || version === 5 ? true : nameEnc;
    const nameCtr =
      bits === 128
        ? crypto.getRandomValues(new Uint8Array(16))
        : crypto.getRandomValues(new Uint8Array(12));
    const dataCtr =
      bits === 128
        ? crypto.getRandomValues(new Uint8Array(16))
        : crypto.getRandomValues(new Uint8Array(12));
    const encName = useNameEnc ? await aesEncrypt(nb, key, nameCtr, 0, bits) : nb;
    logical.push(...u16be(nb.length), ...encName, ...u64be(f.data.length));
    if (useNameEnc) logical.push(...nameCtr);
    logical.push(...dataCtr);
    meta.push({ dataCtr, useNameEnc });
  }

  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    const ctr = meta[i].dataCtr;
    const enc = version === 1 ? f.data : await aesEncrypt(f.data, key, ctr, 0, bits);
    logical.push(...enc);
  }

  const { w, h } = pickSize(logical.length, bpp);
  return writeBmp(w, h, bpp, logical, chMap);
}

/** 按 chMap 读出条目对应的数据（模拟 serveDecodeStream 的错误路径） */
export { u32be, u64be, u16be };

// ── 历史 24-bit 编码器（复刻 f9a5e2b 的 buildBMPStream）──
// 像素区内 k² 像素，[2,1,0] 通道映射；像素区 = (3w+rp)*h ≥ ps，数据不跨入尾巴。

export function buildBMPStream24(payloadSize, onRow) {
  const ps = 8 + payloadSize;
  const np = Math.ceil(ps / 3);
  const sz = Math.max(4, Math.ceil(Math.sqrt(np)));
  const w = sz,
    h = sz;
  const st = w * 3;
  const rp = (4 - (st % 4)) % 4;
  const rb = st + rp;
  const pds = rb * h;
  const fs = 14 + 40 + pds;

  const hdr = new ArrayBuffer(54);
  const v = new DataView(hdr);
  v.setUint8(0, 0x42);
  v.setUint8(1, 0x4d);
  v.setUint32(2, fs, true);
  v.setUint16(6, 0, true);
  v.setUint16(8, 0, true);
  v.setUint32(10, 54, true);
  v.setUint32(14, 40, true);
  v.setInt32(18, w, true);
  v.setInt32(22, -h, true);
  v.setUint16(26, 1, true);
  v.setUint16(28, 24, true);
  v.setUint32(30, 0, true);
  v.setUint32(34, pds, true);
  v.setInt32(38, 2835, true);
  v.setInt32(42, 2835, true);
  v.setUint32(46, 0, true);
  v.setUint32(50, 0, true);

  let rowBuf = new Uint8Array(rb);
  let col = 0,
    rowIdx = 0;
  let bp = 0;
  const ch = [2, 1, 0];
  let writeChain = Promise.resolve();

  function flushRow() {
    if (onRow) {
      const copy = new Uint8Array(rowBuf);
      writeChain = writeChain.then(() => onRow(copy));
    }
    rowBuf = new Uint8Array(rb);
    col = 0;
    rowIdx++;
  }

  return {
    w,
    h,
    pds,
    fs,
    header: new Uint8Array(hdr),
    wChunk(arr) {
      let i = 0,
        n = arr.length;
      while (i < n && bp < ps) {
        if (bp % 3 === 0 && i + 3 <= n && bp + 3 <= ps) {
          const off = col * 3;
          rowBuf[off + 2] = arr[i];
          rowBuf[off + 1] = arr[i + 1];
          rowBuf[off + 0] = arr[i + 2];
          i += 3;
          bp += 3;
          col++;
        } else {
          const off = col * 3;
          rowBuf[off + ch[bp % 3]] = arr[i];
          i++;
          bp++;
          if (bp % 3 === 0) col++;
        }
        if (col >= w) flushRow();
      }
    },
    w8(n) {
      this.wChunk(new Uint8Array([n]));
    },
    w16(n) {
      this.wChunk(new Uint8Array([n >>> 8, n & 255]));
    },
    w32(n) {
      this.wChunk(new Uint8Array([n >>> 24, n >>> 16, n >>> 8, n & 255]));
    },
    pad() {
      if (bp < ps) this.wChunk(new Uint8Array(ps - bp));
      if (col > 0 && onRow) {
        const copy = new Uint8Array(rowBuf);
        writeChain = writeChain.then(() => onRow(copy));
        rowIdx++;
      }
      while (rowIdx < h && onRow) {
        const copy = new Uint8Array(rb);
        writeChain = writeChain.then(() => onRow(copy));
        rowIdx++;
      }
    },
    flushAll() {
      return writeChain;
    },
  };
}

function concat(list) {
  const n = list.reduce((s, a) => s + a.length, 0);
  const out = new Uint8Array(n);
  let o = 0;
  for (const a of list) {
    out.set(a, o);
    o += a.length;
  }
  return out;
}

/** 用历史 24-bit 编码器生成 F2P1 样本 */
export async function encodeF2P1History(entries) {
  const files = entries.map((e) => new File([e.data], e.name));
  const desc = entries.map((e) => ({ name: e.name, size: e.data.length }));
  let ms = 8;
  for (const f of desc) ms += 2 + te.encode(f.name).length + 4;
  const ds = desc.reduce((s, f) => s + f.size, 0);

  const rows = [];
  const bmp = buildBMPStream24(ms + ds, (r) => rows.push(r));
  bmp.w32(F2P1);
  bmp.w32(desc.length);
  for (const f of desc) {
    const nb = te.encode(f.name);
    bmp.w16(nb.length);
    bmp.wChunk(nb);
    bmp.w32(f.size);
  }
  for (const f of files) {
    let pos = 0;
    while (pos < f.size) {
      const end = Math.min(pos + 65536, f.size);
      const buf = await f.slice(pos, end).arrayBuffer();
      bmp.wChunk(new Uint8Array(buf));
      pos = end;
    }
  }
  bmp.pad();
  await bmp.flushAll();
  return new Blob([concat([bmp.header, ...rows])]);
}

