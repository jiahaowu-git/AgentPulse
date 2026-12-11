/**
 * 生成 AgentPulse 桌面端图标。
 *
 * 纯 Node 实现（zlib + 手写 PNG chunk + 手写 ICO 容器），不引入任何图形库。
 * 图案与看板顶栏的品牌标记一致：深色圆角底 + 三根渐变竖条。
 *
 * 产物：
 *   desktop/icon.png   256×256 PNG（应用图标 / 窗口图标）
 *   desktop/icon.ico   多尺寸 ICO（Windows 安装包与资源管理器图标必需）
 *
 * 用法：node make-icon.js
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT_DIR = path.join(__dirname, 'desktop');
const BASE_SIZE = 256;
/** ICO 内嵌的尺寸序列（Windows 会按需挑选）。 */
const ICO_SIZES = [16, 24, 32, 48, 64, 128, 256];

/* ------------------------------- PNG 编码 ------------------------------- */

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buffer) {
  let c = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) c = CRC_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([length, body, crc]);
}

function encodePng(width, height, rgba) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (width * 4 + 1)] = 0; // filter: none
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/* ------------------------------- ICO 编码 ------------------------------- */

/**
 * 把若干张 PNG 打包成一个 ICO。
 * Vista 之后的 ICO 允许直接内嵌 PNG 图像，无需 BMP 解码。
 */
function encodeIco(images) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: icon
  header.writeUInt16LE(images.length, 4);

  const entries = [];
  let offset = 6 + images.length * 16;
  for (const { size, png } of images) {
    const entry = Buffer.alloc(16);
    entry.writeUInt8(size >= 256 ? 0 : size, 0); // 0 表示 256
    entry.writeUInt8(size >= 256 ? 0 : size, 1);
    entry.writeUInt8(0, 2); // 调色板数量
    entry.writeUInt8(0, 3); // reserved
    entry.writeUInt16LE(1, 4); // color planes
    entry.writeUInt16LE(32, 6); // bits per pixel
    entry.writeUInt32LE(png.length, 8);
    entry.writeUInt32LE(offset, 12);
    entries.push(entry);
    offset += png.length;
  }

  return Buffer.concat([header, ...entries, ...images.map((item) => item.png)]);
}

/* ------------------------------- 绘制 ------------------------------- */

/** 有符号距离场：圆角矩形。 */
function roundedRectDistance(x, y, cx, cy, halfW, halfH, radius) {
  const dx = Math.abs(x - cx) - (halfW - radius);
  const dy = Math.abs(y - cy) - (halfH - radius);
  const outside = Math.hypot(Math.max(dx, 0), Math.max(dy, 0));
  return outside + Math.min(Math.max(dx, dy), 0) - radius;
}

/**
 * 按给定尺寸绘制图标，返回 RGBA 像素缓冲。
 * 所有几何量都相对 256 基准等比缩放，小尺寸下形状一致。
 */
function drawIcon(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const scale = size / BASE_SIZE;

  const setPixel = (x, y, r, g, b, a) => {
    if (x < 0 || y < 0 || x >= size || y >= size) return;
    const index = (y * size + x) * 4;
    const alpha = a / 255;
    const prevA = rgba[index + 3] / 255;
    const outA = alpha + prevA * (1 - alpha);
    if (outA <= 0) return;
    rgba[index] = Math.round((r * alpha + rgba[index] * prevA * (1 - alpha)) / outA);
    rgba[index + 1] = Math.round((g * alpha + rgba[index + 1] * prevA * (1 - alpha)) / outA);
    rgba[index + 2] = Math.round((b * alpha + rgba[index + 2] * prevA * (1 - alpha)) / outA);
    rgba[index + 3] = Math.round(outA * 255);
  };

  const MARGIN = 18 * scale;
  const RADIUS = 52 * scale;

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const d = roundedRectDistance(
        x + 0.5,
        y + 0.5,
        size / 2,
        size / 2,
        size / 2 - MARGIN,
        size / 2 - MARGIN,
        RADIUS,
      );
      const alpha = Math.min(1, Math.max(0, 0.5 - d));
      if (alpha <= 0) continue;
      // 背景：深空蓝 → 近黑的对角渐变
      const t = (x + y) / (size * 2);
      const r = Math.round(14 + t * 10);
      const g = Math.round(18 + t * 14);
      const b = Math.round(34 + t * 26);
      setPixel(x, y, r, g, b, Math.round(alpha * 255));
    }
  }

  // 三根竖条（品牌标记），带柔和外发光
  const BARS = [
    { cx: 92, halfW: 15, color: [52, 211, 153] },
    { cx: 128, halfW: 15, color: [91, 140, 255] },
    { cx: 164, halfW: 15, color: [176, 124, 255] },
  ];
  const BAR_TOP = 78 * scale;
  const BAR_BOTTOM = 178 * scale;

  for (const bar of BARS) {
    const cx = bar.cx * scale;
    const halfW = bar.halfW * scale;

    // 外发光
    for (let y = Math.floor(BAR_TOP - 22 * scale); y < BAR_BOTTOM + 22 * scale; y += 1) {
      for (let x = Math.floor(cx - 34 * scale); x < cx + 34 * scale; x += 1) {
        const d = roundedRectDistance(
          x + 0.5,
          y + 0.5,
          cx,
          (BAR_TOP + BAR_BOTTOM) / 2,
          halfW + 14 * scale,
          (BAR_BOTTOM - BAR_TOP) / 2 + 14 * scale,
          28 * scale,
        );
        const glow = Math.max(0, 1 - Math.abs(d) / (22 * scale));
        if (glow > 0) {
          const [r, g, b] = bar.color;
          setPixel(x, y, r, g, b, Math.round(glow * glow * 46));
        }
      }
    }

    // 本体
    for (let y = Math.floor(BAR_TOP); y < BAR_BOTTOM; y += 1) {
      for (let x = Math.floor(cx - halfW); x < cx + halfW; x += 1) {
        const d = roundedRectDistance(
          x + 0.5,
          y + 0.5,
          cx,
          (BAR_TOP + BAR_BOTTOM) / 2,
          halfW,
          (BAR_BOTTOM - BAR_TOP) / 2,
          halfW,
        );
        const alpha = Math.min(1, Math.max(0, 0.5 - d));
        if (alpha <= 0) continue;
        const [r, g, b] = bar.color;
        const t = (y - BAR_TOP) / (BAR_BOTTOM - BAR_TOP);
        setPixel(
          x,
          y,
          Math.round(r * (1 - t * 0.25)),
          Math.round(g * (1 - t * 0.18)),
          Math.round(b * (1 - t * 0.1)),
          Math.round(alpha * 255),
        );
      }
    }
  }

  return rgba;
}

/* ------------------------------- 输出 ------------------------------- */

fs.mkdirSync(OUT_DIR, { recursive: true });

const mainRgba = drawIcon(BASE_SIZE);
const mainPng = encodePng(BASE_SIZE, BASE_SIZE, mainRgba);
fs.writeFileSync(path.join(OUT_DIR, 'icon.png'), mainPng);
console.log(`icon.png written: ${mainPng.length} bytes`);

const icoImages = ICO_SIZES.map((size) => {
  const png = encodePng(size, size, drawIcon(size));
  return { size, png };
});
const ico = encodeIco(icoImages);
fs.writeFileSync(path.join(OUT_DIR, 'icon.ico'), ico);
console.log(`icon.ico written: ${ico.length} bytes (${ICO_SIZES.join('/')})`);
