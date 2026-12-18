#!/usr/bin/env node
/**
 * RENDER — dựng mp4 9:16 từ scenes.json.
 *
 *   node scripts/render.mjs jobs/<id>.json
 *   → jobs/<id>/final.mp4
 *
 * Cách làm: dựng một trang HTML 1080x1920 theo giao diện "B" (nền sáng, thẻ ảnh
 * bo góc, tiêu đề lớn của từng cảnh, khối giá, phụ đề karaoke tô xanh), rồi
 * CHỤP TỪNG FRAME bằng Puppeteer theo
 * một đồng hồ ảo — không quay realtime. Nhờ vậy phụ đề khớp tiếng frame-chính-xác,
 * không phụ thuộc máy nhanh hay chậm. Frame đẩy thẳng vào ffmpeg để mã hoá.
 *
 * Chạy sau align.mjs (cần scenes[].start_sec/end_sec + subtitle.cues).
 * Nếu có jobs/<id>/voice.mp3 sẽ ghép giọng; luôn ghép nhạc nền assets/bgm.mp4.
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import puppeteer from 'puppeteer-core';
import { appendOutro } from './outro.mjs';

const FPS = 30;
const W = 1080;
const H = 1920;
const FADE = 0.25; // giây crossfade giữa các cảnh

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const file = process.argv[2];
if (!file) {
  console.error('Dùng: node scripts/render.mjs jobs/<id>.json');
  process.exit(2);
}

// --- tìm Chrome cho puppeteer-core ------------------------------------------
function findChrome() {
  if (process.env.PUPPETEER_EXECUTABLE_PATH) return process.env.PUPPETEER_EXECUTABLE_PATH;
  const cache = path.join(os.homedir(), '.cache', 'puppeteer', 'chrome');
  if (fs.existsSync(cache)) {
    const builds = fs.readdirSync(cache).sort().reverse();
    for (const b of builds) {
      const app = path.join(cache, b, 'chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing');
      if (fs.existsSync(app)) return app;
      const lin = path.join(cache, b, 'chrome-linux64', 'chrome');
      if (fs.existsSync(lin)) return lin;
    }
  }
  for (const p of [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium-browser',
  ]) if (fs.existsSync(p)) return p;
  throw new Error('Không tìm thấy Chrome. Set PUPPETEER_EXECUTABLE_PATH.');
}

// --- đọc job ----------------------------------------------------------------
const job = JSON.parse(fs.readFileSync(file, 'utf8'));
const dir = path.join(path.dirname(file), path.basename(file, '.json'));
fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });

const cues = job.subtitle?.cues || [];
const bySku = new Map((job.products || []).map((p) => [p.sku, p]));

// timeline từng cảnh: ưu tiên start_sec/end_sec do align.mjs đo; nếu chưa có thì cộng dồn duration
let cursor = 0;
const scenes = job.scenes.map((s, i) => {
  const start = s.start_sec ?? cursor;
  const end = s.end_sec ?? start + s.duration_sec;
  cursor = end;
  const prod = bySku.get(s.sku_ref) || job.products?.[0];
  return { ...s, idx: s.idx ?? i, start, end, prod };
});
const total = Number((job.audio?.measured_duration_sec || scenes.at(-1).end + 0.2).toFixed(3));

// --- tải ảnh sản phẩm -------------------------------------------------------
async function download(urlStr, dest) {
  const res = await fetch(urlStr, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      'Referer': 'https://lucas.vn/',
      'Accept': 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8',
      'Accept-Language': 'vi,en-US;q=0.9,en;q=0.8',
      'x-lucas-key': 'lucas-daily-reel-secret',
    },
  });
  if (!res.ok) {
    const body = await res.text();
    const server = res.headers.get("server");
    const cfRay = res.headers.get("cf-ray");
    throw new Error(`tải ảnh ${res.status} [server: ${server}, cf-ray: ${cfRay}]: ${urlStr} | body: ${body.slice(0, 200).replace(/\s+/g, " ")}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 5000) throw new Error(`ảnh nghi hỏng (${buf.length}B): ${urlStr}`);
  fs.writeFileSync(dest, buf);
}

// --- tải ảnh sản phẩm + đo tỉ lệ ---------------------------------------------
// Ảnh vuông (đa số ảnh Lucas) phủ kín thẻ; ảnh lệch tỉ lệ thì đặt trọn trong thẻ
// nền trắng để không bị cắt mất sản phẩm.
function probeSize(f) {
  try {
    const out = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0',
      '-show_entries', 'stream=width,height', '-of', 'csv=p=0', f]).toString().trim();
    const [w, h] = out.split(',').map(Number);
    return w > 0 && h > 0 ? w / h : 1;
  } catch { return 1; }
}
const imgMap = new Map(); // url -> { file, ratio }
for (const s of scenes) {
  const src = s.asset?.src || s.prod?.image;
  if (!src) throw new Error(`cảnh ${s.idx}: không có ảnh (asset.src hoặc product.image)`);
  if (!imgMap.has(src)) {
    const name = `assets/img-${imgMap.size}.png`;
    const dest = path.join(dir, name);
    if (!fs.existsSync(dest) || fs.statSync(dest).size < 5000) {
      process.stdout.write(`  tải ${src.slice(0, 60)}… `);
      await download(src, dest);
      console.log('ok');
    }
    imgMap.set(src, { file: name, ratio: probeSize(dest) });
  }
  const e = imgMap.get(src);
  s._img = e.file;
  s._fit = Math.abs(e.ratio - 1) < 0.12 ? 'cover' : 'contain';
}

// --- font + logo ---------------------------------------------------------------
fs.cpSync(path.join(root, 'assets', 'fonts'), path.join(dir, 'assets', 'fonts'), { recursive: true });
fs.copyFileSync(path.join(root, 'assets', 'logo.png'), path.join(dir, 'assets', 'logo.png'));

// --- giao diện "B": nền sáng, thẻ ảnh bo góc, tiêu đề đen lớn, xanh thương hiệu --
// Bố cục theo rules/visual.md: chừa 220px trên, 320px dưới; mọi chữ nằm trong y 220–1600.
const BLUE = '#1D5BFF';
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const vnd = (n) => Math.round(Number(n)).toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.') + 'đ';

// Tiêu đề: tách từng chữ để chạy chữ; cụm headline_em tô xanh.
function headlineHtml(text, em) {
  const words = String(text).split(/\s+/).filter(Boolean);
  const emWords = String(em || '').split(/\s+/).filter(Boolean);
  let from = -1;
  if (emWords.length) {
    for (let k = 0; k + emWords.length <= words.length; k++) {
      if (emWords.every((w, j) => words[k + j].replace(/[,.!?]+$/, '') === w.replace(/[,.!?]+$/, ''))) { from = k; break; }
    }
  }
  return words.map((w, i) => {
    const on = from >= 0 && i >= from && i < from + emWords.length;
    return `<span class="w${on ? ' em' : ''}">${esc(w)}</span>`;
  }).join(' ');
}
function headlineSize(text, role) {
  const n = String(text).length;
  if (role === 'hook') return n <= 20 ? 112 : n <= 32 ? 100 : 88;
  return n <= 14 ? 104 : n <= 22 ? 92 : 80;
}

const badgeScene = scenes.find((s) => s.overlay?.price_badge) || scenes.find((s) => s.role === 'price') || null;
scenes.forEach((s) => {
  // Job cũ chưa có headline: hook lấy luôn câu hook, các cảnh khác để phụ đề hiện to thay chỗ.
  s._head = s.role === 'price' ? '' : (s.headline || (s.role === 'hook' ? s.text.replace(/[.。]+$/, '') : ''));
  s._em = s.headline ? (s.headline_em || '') : '';
});

const cardsHtml = scenes.map((s) => {
  const focusY = s.asset?.focus === 'top' ? '18%' : s.asset?.focus === 'bottom' ? '82%' : '50%';
  return `<div class="card" data-i="${s.idx}"><img class="${s._fit}" src="${s._img}" style="object-position:50% ${focusY}"></div>`;
}).join('\n');
const ambHtml = scenes.map((s) => `<div class="amb" style="background-image:url(${s._img})"></div>`).join('\n');
const headsHtml = scenes.map((s) => s._head
  ? `<div class="head" data-i="${s.idx}" style="font-size:${headlineSize(s._head, s.role)}px">${headlineHtml(s._head, s._em)}</div>`
  : `<div class="head" data-i="${s.idx}"></div>`).join('\n');
const barHtml = scenes.map(() => '<i><b></b></i>').join('');

let priceHtml = '';
if (badgeScene) {
  const p = badgeScene.prod || {};
  const so = vnd(p.price_vnd || 0);
  const size = so.length <= 8 ? 160 : so.length <= 10 ? 140 : 124;
  const giam = p.regular_vnd && p.discount_pct ? `−${p.discount_pct}%` : '';
  priceHtml = `<div id="price">
    <div class="tu">${p.price_is_from ? 'Chỉ từ' : 'Giá tại Lucas'}</div>
    <div class="so" style="font-size:${size}px">${so}</div>
    <div class="hang">${p.regular_vnd ? `<span class="goc">${vnd(p.regular_vnd)}</span>` : ''}${giam ? `<span class="tag">${giam}</span>` : '<span class="tag nhat">Chính hãng</span>'}</div>
  </div>`;
}

// Phụ đề: mỗi cue một khối, chữ đã đọc đậm, chữ đang đọc xanh, chữ sắp đọc xám nhạt.
// Ẩn ở cảnh hook (tiêu đề đã là câu hook) và cảnh giá (khối giá đã nói thay).
const subHidden = new Set(scenes.map((s, k) => (s.role === 'price' || (s.role === 'hook' && s._head) ? k : -1)).filter((k) => k >= 0));
const subCues = cues.filter((c) => !subHidden.has(c.scene));
const subHtml = subCues.map((c, ci) => {
  const lon = !scenes[c.scene]?._head;
  // Khung rộng 880px chứa ~30 chữ cái/dòng: để trình duyệt tự xuống dòng theo bề
  // ngang thay vì ép theo c.lines (chia 22 ký tự cho giao diện cũ, hay cắt "nhà sản | xuất").
  const toks = c.lines.join(' ').split(/\s+/).filter(Boolean);
  return `<div class="cue${lon ? ' lon' : ''}" data-c="${ci}">${toks.map((tok, k) => `<span class="w" data-k="${k}">${esc(tok)}</span>`).join(' ')}</div>`;
}).join('\n');

const html = `<!doctype html>
<html lang="vi"><head><meta charset="utf-8">
<link rel="stylesheet" href="assets/fonts/fonts.css">
<style>
  @font-face{font-family:'BVP';src:url(assets/fonts/BeVietnamPro-Medium.ttf);font-weight:500}
  @font-face{font-family:'BVP';src:url(assets/fonts/BeVietnamPro-SemiBold.ttf);font-weight:600}
  @font-face{font-family:'BVP';src:url(assets/fonts/BeVietnamPro-Bold.ttf);font-weight:700}
  *{margin:0;padding:0;box-sizing:border-box}
  html,body{width:${W}px;height:${H}px;overflow:hidden;background:#F4F5F8;color:#0B0F19;
    font-family:'BVP','Inter',sans-serif;-webkit-font-smoothing:antialiased}
  #bg{position:absolute;inset:0;background:linear-gradient(180deg,#F8F9FC 0%,#EDEFF4 100%)}
  #ambient .amb{position:absolute;inset:-12%;background-size:cover;background-position:center;
    filter:blur(110px) saturate(1.5);opacity:0}
  #glow{position:absolute;width:1500px;height:1500px;left:-200px;top:-560px;border-radius:50%;
    background:radial-gradient(circle,rgba(29,91,255,.15) 0%,rgba(29,91,255,0) 62%)}
  #bar{position:absolute;top:206px;left:100px;right:100px;display:flex;gap:10px}
  #bar i{flex:1;height:6px;border-radius:3px;background:rgba(11,15,25,.10);position:relative;overflow:hidden}
  #bar b{position:absolute;left:0;top:0;bottom:0;width:0;background:${BLUE};border-radius:3px}
  #brand{position:absolute;top:234px;left:100px;right:100px;height:50px;display:flex;align-items:center;justify-content:space-between}
  #brand .wm{font-weight:700;font-size:34px;letter-spacing:-.5px}
  #brand .wm span{color:${BLUE}}
  #brand .chip{font-weight:600;font-size:24px;color:#3B4252;background:#fff;border-radius:999px;padding:8px 20px;
    box-shadow:0 4px 14px rgba(11,15,25,.06)}
  .card{position:absolute;left:100px;top:304px;width:880px;height:880px;border-radius:56px;overflow:hidden;background:#fff;
    box-shadow:0 40px 90px rgba(20,40,120,.20),0 8px 24px rgba(11,15,25,.08);opacity:0;will-change:transform,opacity}
  .card img{width:100%;height:100%;display:block;will-change:transform}
  .card img.cover{object-fit:cover}
  .card img.contain{object-fit:contain;padding:36px}
  .head{position:absolute;left:100px;right:100px;top:1226px;font-weight:700;letter-spacing:-2.5px;line-height:1.06;opacity:0}
  .head .w{display:inline-block;will-change:transform,opacity}
  .head .em{color:${BLUE}}
  #price{position:absolute;left:100px;right:100px;top:1214px;opacity:0}
  #price .tu{font-size:40px;font-weight:600;color:#59606E}
  #price .so{font-weight:700;letter-spacing:-5px;line-height:1.04;color:#0B0F19;transform-origin:left center}
  #price .hang{display:flex;align-items:center;gap:22px;margin-top:16px}
  #price .goc{font-size:46px;color:#8A909C;text-decoration:line-through;font-weight:500}
  #price .tag{background:${BLUE};color:#fff;font-weight:700;font-size:44px;padding:10px 24px;border-radius:18px}
  #price .tag.nhat{font-size:34px;padding:10px 22px}
  #sub .cue{position:absolute;left:100px;right:100px;top:1456px;font-weight:600;font-size:50px;line-height:1.3;
    color:#2B3140;display:none}
  #sub .cue.lon{top:1226px;font-size:64px;font-weight:700;color:#0B0F19;letter-spacing:-1px}
  #sub .w.sau{color:#99A0AC}
  #sub .w.on{color:${BLUE}}
</style></head>
<body>
  <div id="bg"></div>
  <div id="ambient">${ambHtml}</div>
  <div id="glow"></div>
  <div id="bar">${barHtml}</div>
  <div id="brand"><div class="wm">Lucas<span>.</span>vn</div><div class="chip">Chính hãng</div></div>
  ${cardsHtml}
  ${headsHtml}
  ${priceHtml}
  <div id="sub">${subHtml}</div>
<script>
const S = ${JSON.stringify(scenes.map((s) => ({ start: s.start, end: s.end, role: s.role })))};
const CUES = ${JSON.stringify(subCues.map((c) => {
  const sceneEnd = scenes[c.scene + 1] ? scenes[c.scene + 1].start : null;
  const sceneStart = scenes[c.scene] ? scenes[c.scene].start : 0;
  return { start: c.start, end: c.end, sceneStart, sceneEnd, words: c.words.map((w) => [w.start, w.end]) };
}))};
const PRICE_I = ${badgeScene ? scenes.indexOf(badgeScene) : -1};
const FADE = ${FADE};
const c01 = (x) => Math.max(0, Math.min(1, x));
const smooth = (x) => { x = c01(x); return x * x * (3 - 2 * x); };
const easeOut = (x) => 1 - Math.pow(1 - c01(x), 3);
const back = (x) => { x = c01(x); const k = 1.6; return 1 + (k + 1) * Math.pow(x - 1, 3) + k * Math.pow(x - 1, 2); };

const cards = [...document.querySelectorAll('.card')];
const imgs = cards.map((c) => c.querySelector('img'));
const ambs = [...document.querySelectorAll('#ambient .amb')];
const heads = [...document.querySelectorAll('.head')];
const headWords = heads.map((h) => [...h.querySelectorAll('.w')]);
const bars = [...document.querySelectorAll('#bar b')];
const price = document.getElementById('price');
const priceParts = price ? [price.querySelector('.tu'), price.querySelector('.so'), price.querySelector('.hang')] : [];
const cueEls = [...document.querySelectorAll('#sub .cue')];
const cueWords = cueEls.map((c) => [...c.querySelectorAll('.w')]);

window.__render = (t) => {
  S.forEach((s, i) => {
    bars[i].style.width = (c01((t - s.start) / Math.max(0.1, s.end - s.start)) * 100).toFixed(2) + '%';
    const next = S[i + 1] ? S[i + 1].start : Infinity;
    const local = t - s.start;
    // Vào: thẻ trồi lên + phóng nhẹ. Cảnh đầu hiện sẵn từ frame 0 (khung đầu cũng là ảnh bìa).
    // Thẻ mới hiện dần đè lên thẻ cũ; thẻ cũ giữ nguyên tới khi thẻ mới hiện đủ rồi mới tắt,
    // nên không bao giờ có hai ảnh mờ chồng nhau.
    const fin = i === 0 ? 1 : easeOut((t - (s.start - FADE)) / (FADE + 0.2));
    const live = t >= s.start - FADE && t < next + 0.25;
    cards[i].style.opacity = live ? fin.toFixed(3) : '0';
    const settle = i === 0 ? 0 : 1 - fin; // cảnh đầu đứng yên: khung 0 là ảnh bìa
    cards[i].style.transform = 'translateY(' + (settle * 14).toFixed(1) + 'px) scale(' + (1 + settle * 0.04).toFixed(4) + ')';
    const fout = 1 - smooth((t - (next - FADE * 0.4)) / FADE);
    const vis = live ? Math.min(fin, fout) : 0;
    // Ảnh trong thẻ zoom chậm 1.0 -> 1.07 suốt cảnh (rules/visual.md: ảnh tĩnh phải có chuyển động).
    const k = c01(local / Math.max(0.1, s.end - s.start));
    imgs[i].style.transform = 'scale(' + (1 + 0.07 * smooth(k)).toFixed(4) + ')';
    if (ambs[i]) ambs[i].style.opacity = (vis * 0.18).toFixed(3);
    // Tiêu đề: từng chữ trồi lên lần lượt; cảnh đầu hiện ngay để khung bìa có chữ.
    const hout = 1 - smooth((t - (next - 0.14)) / 0.14);
    heads[i].style.opacity = t >= s.start - FADE && t < next ? hout.toFixed(3) : '0';
    headWords[i].forEach((w, j) => {
      const p = i === 0 ? 1 : easeOut((local - 0.06 - j * 0.055) / 0.3);
      w.style.opacity = p.toFixed(3);
      w.style.transform = 'translateY(' + ((1 - p) * 28).toFixed(1) + 'px)';
    });
  });

  if (price && PRICE_I >= 0) {
    const s = S[PRICE_I];
    const next = S[PRICE_I + 1] ? S[PRICE_I + 1].start : Infinity;
    const on = t >= s.start - 0.05 && t < next;
    price.style.opacity = on ? (1 - smooth((t - (next - 0.14)) / 0.14)).toFixed(3) : '0';
    const local = t - s.start;
    const [tu, so, hang] = priceParts;
    tu.style.opacity = easeOut(local / 0.25).toFixed(3);
    const pb = back(local / 0.45);
    so.style.opacity = c01(local / 0.15).toFixed(3);
    so.style.transform = 'scale(' + (0.86 + 0.14 * pb).toFixed(4) + ')';
    const ph = easeOut((local - 0.3) / 0.3);
    hang.style.opacity = ph.toFixed(3);
    hang.style.transform = 'translateY(' + ((1 - ph) * 20).toFixed(1) + 'px)';
  }

  // Phụ đề: cue đang đọc, giữ tới khi cue sau bắt đầu (tối đa +0.5s) để chữ không nhấp nháy.
  let cur = -1;
  CUES.forEach((c, ci) => {
    let until = CUES[ci + 1] ? Math.min(CUES[ci + 1].start, c.end + 0.5) : c.end + 0.5;
    if (c.sceneEnd != null) until = Math.min(until, c.sceneEnd - 0.02);
    if (t >= Math.max(c.start - 0.06, c.sceneStart + 0.04) && t < until) cur = ci;
  });
  cueEls.forEach((el, ci) => {
    el.style.display = ci === cur ? 'block' : 'none';
    if (ci !== cur) return;
    CUES[ci].words.forEach(([a, b], wi) => {
      const w = cueWords[ci][wi];
      if (!w) return;
      w.className = 'w' + (t >= b ? '' : t >= a ? ' on' : ' sau');
    });
  });
};
window.__ready = true;
</script>
</body></html>`;

const htmlPath = path.join(dir, 'render.html');
fs.writeFileSync(htmlPath, html);

// --- chụp frame -> ffmpeg ---------------------------------------------------
const nFrames = Math.ceil(total * FPS);
console.log(`\nRender ${W}x${H} @ ${FPS}fps · ${total}s · ${nFrames} frame`);

const silent = path.join(dir, 'silent.mp4');
const ff = spawn('ffmpeg', [
  '-y', '-loglevel', 'error',
  '-f', 'image2pipe', '-framerate', String(FPS), '-i', 'pipe:0',
  '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '18', '-r', String(FPS),
  silent,
], { stdio: ['pipe', 'inherit', 'inherit'] });

const browser = await puppeteer.launch({
  executablePath: findChrome(),
  headless: 'new',
  args: ['--no-sandbox', '--force-color-profile=srgb', '--hide-scrollbars'],
});
const page = await browser.newPage();
await page.setViewport({ width: W, height: H, deviceScaleFactor: 1 });
await page.goto('file://' + path.resolve(htmlPath), { waitUntil: 'load' });
await page.evaluate(() => document.fonts.ready);
await page.waitForFunction('window.__ready === true');

const writeFrame = (buf) =>
  new Promise((resolve) => {
    if (ff.stdin.write(buf)) resolve();
    else ff.stdin.once('drain', resolve);
  });

const t0 = Date.now();
for (let f = 0; f < nFrames; f++) {
  const t = f / FPS;
  await page.evaluate((tt) => window.__render(tt), t);
  const buf = await page.screenshot({ type: 'png', optimizeForSpeed: true });
  await writeFrame(buf);
  if (f % 60 === 0 || f === nFrames - 1) {
    process.stdout.write(`\r  frame ${f + 1}/${nFrames}`);
  }
}
process.stdout.write('\n');
ff.stdin.end();
await new Promise((res, rej) => { ff.on('close', (c) => (c === 0 ? res() : rej(new Error('ffmpeg frame exit ' + c)))); });
await browser.close();
console.log(`  frames xong sau ${((Date.now() - t0) / 1000).toFixed(0)}s → ${path.basename(silent)}`);

// --- ghép audio (xoay vòng kho nhạc assets/bgm/ + chuẩn hoá -17.5 LUFS + cắt intro 15-20s) ---
const BGM_EXTS = new Set(['.mp3', '.m4a', '.aac', '.wav', '.ogg', '.opus', '.flac', '.mp4']);
function hashId(s) {
  let h = 2166136261;
  for (const ch of String(s)) {
    h ^= ch.charCodeAt(0);
    h = Math.imul(h, 16777619) >>> 0;
  }
  h ^= h >>> 16;
  h = Math.imul(h, 2246822507) >>> 0;
  h ^= h >>> 13;
  return h >>> 0;
}
function pickBgm(jobId) {
  const bgmDir = path.join(root, 'assets', 'bgm');
  const list = fs.existsSync(bgmDir)
    ? fs.readdirSync(bgmDir).filter((f) => BGM_EXTS.has(path.extname(f).toLowerCase())).sort()
        .map((f) => path.join(bgmDir, f))
    : [];
  if (!list.length) {
    const legacy = path.join(root, 'assets', 'bgm.mp4');
    return fs.existsSync(legacy) ? legacy : null;
  }
  return list[hashId(jobId) % list.length];
}
function probeDur(f) {
  try {
    const out = execFileSync('ffprobe',
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', f]).toString().trim();
    const d = parseFloat(out);
    return d > 0 ? d : 0;
  } catch { return 0; }
}
function probeLufs(f) {
  const r = spawnSync('ffmpeg', ['-hide_banner', '-i', f, '-af', 'ebur128', '-f', 'null', '-'],
    { encoding: 'utf8' });
  const m = (r.stderr || '').match(/Integrated loudness:[\s\S]*?I:\s*(-?\d+(?:\.\d+)?)\s*LUFS/);
  return m ? parseFloat(m[1]) : -17.5;
}

const rawVoice = job.audio?.voice_path;
const resolvedVoice = rawVoice
  ? (fs.existsSync(rawVoice) ? rawVoice : path.join(root, rawVoice))
  : path.join(dir, 'voice.mp3');
const voice = fs.existsSync(resolvedVoice) ? resolvedVoice : null;
const jobKey = job.id || path.basename(file, '.json');
const bgm = job.audio?.bgm !== 'none' ? pickBgm(jobKey) : null;
const finalMp4 = path.join(dir, 'final.mp4');

if (voice || bgm) {
  const args = ['-y', '-loglevel', 'error', '-i', silent];
  const parts = [];
  let ai = 1;
  if (voice) { args.push('-i', voice); parts.push({ role: 'voice', idx: ai++ }); }
  let bgmGainDb = '0';
  if (bgm) {
    const bgmLufs = probeLufs(bgm);
    bgmGainDb = (-17.5 - bgmLufs).toFixed(2);
    const bgmDur = probeDur(bgm);
    const wantSkip = 15 + (hashId(jobKey + '#skip') % 6);
    const bgmStart = bgmDur > total + 1 ? Math.max(0, Math.min(wantSkip, bgmDur - total - 0.3)) : 0;
    console.log(`  ♫ Nhạc nền: ${path.basename(bgm)} (${bgmLufs} LUFS -> bù ${bgmGainDb} dB, vào từ ${bgmStart.toFixed(1)}s)`);
    if (bgmStart > 0) args.push('-ss', bgmStart.toFixed(2));
    args.push('-stream_loop', '-1', '-i', bgm);
    parts.push({ role: 'bgm', idx: ai++ });
  }

  const ducked = voice ? 0.14 : 0.35;
  const fadeAt = Math.max(0, total - 1.2).toFixed(2);
  const fl = [];
  const labels = [];
  for (const p of parts) {
    if (p.role === 'bgm') {
      fl.push(`[${p.idx}:a]atrim=0:${total},asetpts=N/SR/TB,volume=${bgmGainDb}dB,volume=${ducked},afade=t=in:st=0:d=0.4,afade=t=out:st=${fadeAt}:d=1.2[a${p.idx}]`);
    } else {
      fl.push(`[${p.idx}:a]volume=1.0[a${p.idx}]`);
    }
    labels.push(`[a${p.idx}]`);
  }
  let audioMap;
  if (labels.length > 1) {
    fl.push(`${labels.join('')}amix=inputs=${labels.length}:duration=longest:normalize=0[mix]`);
    audioMap = '[mix]';
  } else {
    audioMap = labels[0];
  }
  args.push('-filter_complex', fl.join(';'),
    '-map', '0:v', '-map', audioMap,
    '-c:v', 'copy', '-c:a', 'aac', '-b:a', '160k',
    '-t', String(total), '-movflags', '+faststart', finalMp4);

  execFileSync('ffmpeg', args, { stdio: 'inherit' });
  fs.rmSync(silent, { force: true });
} else {
  fs.renameSync(silent, finalMp4);
}

// --- [V2] SFX: whoosh-thud mỗi lần cắt cảnh + chime pop khi badge giá bật ---
const cutTimes = scenes.slice(1).map((s) => s.start);
if ((voice || bgm) && cutTimes.length) {
  const whoosh = path.join(dir, 'assets', 'whoosh.wav');
  const pop = path.join(dir, 'assets', 'pop.wav');
  const userWhoosh = path.join(root, 'assets', 'sfx', 'whoosh.wav');
  const userPop = path.join(root, 'assets', 'sfx', 'pop.wav');
  if (fs.existsSync(userWhoosh)) fs.copyFileSync(userWhoosh, whoosh);
  else execFileSync('ffmpeg', [
    '-y', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'anoisesrc=d=0.34:c=brown:r=44100:a=0.6',
    '-f', 'lavfi', '-i', 'sine=frequency=95:duration=0.22:sample_rate=44100',
    '-filter_complex',
    '[0:a]highpass=f=140,lowpass=f=2200,afade=t=in:d=0.09,afade=t=out:st=0.11:d=0.22[air];' +
    '[1:a]afade=t=out:st=0.01:d=0.20:curve=exp,volume=0.55[sub];' +
    '[air][sub]amix=inputs=2:normalize=0',
    whoosh,
  ]);
  if (fs.existsSync(userPop)) fs.copyFileSync(userPop, pop);
  else execFileSync('ffmpeg', [
    '-y', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'sine=frequency=880:duration=0.24:sample_rate=44100',
    '-f', 'lavfi', '-i', 'sine=frequency=1318.5:duration=0.28:sample_rate=44100',
    '-filter_complex',
    '[0:a]afade=t=out:st=0.01:d=0.22:curve=exp,volume=0.45[s1];' +
    '[1:a]adelay=28|28,afade=t=out:st=0.02:d=0.24:curve=exp,volume=0.40[s2];' +
    '[s1][s2]amix=inputs=2:normalize=0',
    pop,
  ]);

  const badgeStart = badgeScene ? badgeScene.start : null;
  const n = cutTimes.length;
  let fc = `[1:a]asplit=${n}` + Array.from({ length: n }, (_, i) => `[w${i}s]`).join('') + ';';
  let labels = '';
  cutTimes.forEach((tt, i) => {
    const ms = Math.max(0, Math.round((tt - 0.06) * 1000));
    fc += `[w${i}s]adelay=${ms}|${ms},volume=0.28[w${i}];`;
    labels += `[w${i}]`;
  });
  const inputs = ['-y', '-loglevel', 'error', '-i', finalMp4, '-i', whoosh];
  let count = n + 1;
  if (badgeStart != null) {
    inputs.push('-i', pop);
    const pms = Math.round(badgeStart * 1000);
    fc += `[2:a]adelay=${pms}|${pms},volume=0.55[pp];`;
    labels += '[pp]';
    count += 1;
  }
  fc += `[0:a]${labels}amix=inputs=${count}:duration=first:normalize=0,alimiter=limit=0.97[mix]`;
  const sfxOut = path.join(dir, 'final-sfx.mp4');
  execFileSync('ffmpeg', [...inputs, '-filter_complex', fc, '-map', '0:v', '-map', '[mix]',
    '-c:v', 'copy', '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart', sfxOut], { stdio: 'inherit' });
  fs.renameSync(sfxOut, finalMp4);
  console.log('  đã trộn SFX (whoosh-thud + chime-pop)');
}

// --- Outro logo Lucas (mặt Lucy → logo, có tiếng) nối vào cuối. Tắt cho một reel: "outro": false trong job ---
const outroAdded = job.outro !== false ? appendOutro(finalMp4, { fps: FPS }) : 0;

const mb = (fs.statSync(finalMp4).size / 1024 / 1024).toFixed(1);
console.log(`\n\x1b[32m✔\x1b[0m ${finalMp4} (${mb} MB, ${(total + outroAdded).toFixed(1)}s${outroAdded ? ' kèm outro' : ''})`);
if (job.audio?.draft) console.log('\x1b[33m▲ Giọng đọc là bản NHÁP (macOS). Thêm ELEVENLABS_API_KEY rồi chạy lại voice→align→render cho bản đăng.\x1b[0m');
