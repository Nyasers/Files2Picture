# 旧格式对照表（F2P1–F2P5）

> 归档说明：F2P1–F2P5 编码器保留在 `src/lib/coders/`，不接入编码入口。编码只使用 F2P6；旧格式仅用于解码兼容与样本生成。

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

## 旧编码器的位深

F2P1–F2P3 编码器使用 `buildBMPStream24`（`f2p-core.js`，从 f9a5e2b 恢复的历史实现）：24-bit、`[2,1,0]` 映射、像素区 `(3w+rp)*h ≥ ps`。F2P4/F2P5/F2P6 使用 32-bit 的 `buildBMPStream`。

测试样本以 `harness-legacy.js` 手工构造为主，L8 另用恢复后的旧编码器生成。
