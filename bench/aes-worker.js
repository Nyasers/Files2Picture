// AES-CTR 吞吐 worker：只做加密，不做别的
self.onmessage = async (e) => {
  const { bytes, keyRaw, counter, chunk } = e.data;
  const key = await crypto.subtle.importKey(
    "raw",
    new Uint8Array(keyRaw),
    { name: "AES-CTR" },
    false,
    ["encrypt"],
  );
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf.subarray(0, Math.min(4096, bytes)));

  const base = new Uint8Array(counter);
  const CH = chunk;
  const t0 = performance.now();
  for (let off = 0; off < bytes; off += CH) {
    const take = Math.min(CH, bytes - off);
    // counter 每块独立即可，只测吞吐
    const ctr = new Uint8Array(base);
    const blk = 1 + (off >> 4);
    let v = blk;
    for (let i = 15; i >= 12; i--) {
      ctr[i] = v & 0xff;
      v = Math.floor(v / 256);
    }
    await crypto.subtle.encrypt(
      { name: "AES-CTR", counter: ctr, length: 128 },
      key,
      buf.subarray(off, off + take),
    );
  }
  self.postMessage({ ms: performance.now() - t0, bytes });
};
