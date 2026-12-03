# 旧格式对照表（F2P1–F2P5）

以下布局由解码器读取路径反推，并用 `harness-legacy.js` 构造样本验证。

## 共同约定

- BMP 头 54 字节，`bfOffBits = 54`
- 像素区行步长：24-bit 为 `w*3 + padding`（padding 使每行 4 字节对齐）；32-bit 为 `w*4`
- 逻辑字节流从像素区第一个像素开始，按通道映射写入

## 版本差异

| 版本 | 位深 | 通道映射 | 元数据起始 | 条目结构 | 加密 |
|---|---|---|---|---|---|
| F2P1 | 24 | `[2,1,0]` | 8 | `nameLen(2) + name + size(4)` | 无 |
| F2P2 | 24 | `[2,1,0]` | 33 | `nameLen(2) + name[+nameNonce(12)] + size(8) + dataNonce(12)` | AES-CTR，`bits=32` |
| F2P3 | 32 | `[2,1,0,3]` | 33 | 同 F2P2 | 同 F2P2 |
| F2P4 | 32 | 无 | 32 | `nameLen(2) + encName + size(8) + nameNonce(12) + dataNonce(12)` | AES-CTR，`bits=32`，名字强制加密 |
| F2P5 | 32 | 无 | 32 | `nameLen(2) + encName + size(8) + nameCounter(16) + dataCounter(16)` | AES-CTR，`bits=128`，名字强制加密 |

## 头部字段偏移

F2P2 / F2P3（共 33 字节）：

```
0   magic(4)
4   fileCount(4)
8   flags(1)        ← bit0 = 名字是否加密
9   salt(16)
25  iter(4)
29  encMagic(4)     ← AES-CTR("F2Px", key, salt[0:12], 0, 32) 前 4B
```

F2P4 / F2P5（共 32 字节）：

```
0   magic(4)
4   fileCount(4)
8   salt(16)
24  iter(4)
28  encMagic(4)     ← F2P4: AES-CTR("F2P4", key, salt[0:12], 0, 32)
                    ← F2P5: AES-CTR("F2P5", key, zeroCtr(16), 0, 128)
```

F2P1（共 8 字节）：`magic(4) + fileCount(4)`，无加密。

## 数据区

- F2P1：明文
- F2P2 / F2P3 / F2P4：每文件独立 `dataNonce(12)`，AES-CTR `bits=32`
- F2P5：每文件独立 `dataCounter(16)`，AES-CTR `bits=128`

## 重要：当前旧编码器与解码器不配套

`src/lib/coders/f2p1-encode.js` 等旧编码器已改用 32-bit 的 `buildBMPStream`，生成的样本是 32-bit BGRA 原生布局；而 F2P1–F2P3 解码器期望 24-bit + 通道映射。两者无法互相还原。旧编码器已不再被任何入口调用（`f2p-encode.js` 不再导出它），属于遗留死代码。

因此测试样本由 `harness-legacy.js` 手工构造，不复用旧编码器。
