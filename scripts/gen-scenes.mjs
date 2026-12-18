#!/usr/bin/env node
/**
 * TỰ SINH scenes.json cho một sản phẩm bằng Claude (thay cho việc viết tay).
 *
 *   node scripts/gen-scenes.mjs <product_id>   -> jobs/<job_id>.json  (in job_id ra stdout + GITHUB_OUTPUT)
 *
 * Claude chỉ viết phần SÁNG TẠO (text từng cảnh + vai + thời lượng + tiêu đề trên hình)
 * và XEM ảnh sản phẩm thật để chọn ảnh hợp từng câu.
 * Code lắp phần cơ học (idx, sku_ref, asset, overlay, products, audio, cta) để
 * chắc chắn khớp schema. Sinh xong tự chạy validate.mjs, lỗi thì nhờ Claude sửa
 * lại tối đa 2 lần. Cần ANTHROPIC_API_KEY.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const KEY = process.env.ANTHROPIC_API_KEY;
const MODEL = process.env.AI_MODEL || 'claude-opus-5-5';
const API = 'https://api.anthropic.com/v1/messages';
const STORE = 'https://lucas.vn/wp-json/wc/store/v1';

const id = process.argv[2];
if (!id) { console.error('Dùng: node scripts/gen-scenes.mjs <product_id>'); process.exit(2); }
if (!KEY) { console.error('Thiếu ANTHROPIC_API_KEY'); process.exit(2); }

let CONFIG = {};
try { CONFIG = JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8')); } catch { /* không có config cũng không sao */ }
// Chọn sẵn giọng nữ ElevenLabs từ config.json để voice.mjs không cần EL_VOICE_SOUTH.
let voiceId = process.env.ELEVEN_VOICE_ID
  || ((CONFIG.voices || []).find((v) => /n[ữu]/i.test(v.name)) || CONFIG.voices?.[0])?.id || null;

// --- lấy sản phẩm thật -------------------------------------------------------
const res = await fetch(`${STORE}/products/${id}`, { headers: { 'User-Agent': 'lucas-daily-reel/1.0' } });
if (!res.ok) { console.error(`Store API ${res.status} cho sản phẩm ${id}`); process.exit(1); }
const p = await res.json();
const div = 10 ** Number(p.prices.currency_minor_unit || 0);
const price = Math.round(Number(p.prices.price) / div);
const regular = p.prices.regular_price ? Math.round(Number(p.prices.regular_price) / div) : null;
const onSale = !!p.on_sale && regular && regular > price;
const discount = onSale ? Math.round((1 - price / regular) * 100) : 0;
const priceIsFrom = p.type === 'variable'; // biến thể -> giá là giá THẤP NHẤT
const images = (p.images || []).map((i) => i.src).filter(Boolean);
if (!images.length) { console.error('Sản phẩm không có ảnh'); process.exit(1); }
const desc = (p.short_description || p.description || '').replace(/<[^>]+>/g, ' ').replace(/&[a-z]+;/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 600);

const product = {
  sku: p.sku || `ID${p.id}`,
  name: p.name,
  price_vnd: price,
  regular_vnd: onSale ? regular : null,
  discount_pct: discount,
  price_is_from: priceIsFrom,
  url: p.permalink,
  image: images[0],
  // Mô tả gốc: validate.mjs dùng để kiểm con số trong tiêu đề trên hình có thật không.
  facts: desc,
};

// --- ảnh thu nhỏ cho Claude XEM rồi chọn ảnh hợp từng cảnh -------------------
// Trước đây cảnh i lấy ảnh thứ i theo vòng, nên câu nói một đằng ảnh một nẻo.
// Tải từng ảnh (cùng header với render.mjs), thu về JPEG 512px bằng ffmpeg.
// Lỗi ảnh nào thì bỏ ảnh đó; không xem được ảnh nào thì quay về chọn theo vòng.
const MAX_THUMBS = 12;
async function thumbs() {
  const out = [];
  const tmp = path.join(root, 'build', 'thumbs');
  fs.mkdirSync(tmp, { recursive: true });
  for (let i = 0; i < Math.min(images.length, MAX_THUMBS); i++) {
    try {
      const r = await fetch(images[i], { headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'Referer': 'https://lucas.vn/', 'x-lucas-key': 'lucas-daily-reel-secret',
      } });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const raw = path.join(tmp, `raw-${i}`);
      const jpg = path.join(tmp, `anh-${i}.jpg`);
      fs.writeFileSync(raw, Buffer.from(await r.arrayBuffer()));
      execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', raw, '-vf', 'scale=512:512:force_original_aspect_ratio=decrease', '-q:v', '4', jpg]);
      out.push({ i, data: fs.readFileSync(jpg).toString('base64') });
    } catch (e) {
      console.warn(`[gen] bỏ ảnh ${i} (${e.message})`);
    }
  }
  return out;
}
const THUMBS = await thumbs();
console.log(`[gen] Claude xem ${THUMBS.length}/${images.length} ảnh sản phẩm`);

const editorial = (() => {
  try { return fs.readFileSync(path.join(root, 'rules', 'editorial.md'), 'utf8'); } catch { return ''; }
})();

const priceStr = price.toLocaleString('vi-VN').replace(/,/g, '.') + 'đ';       // 1.700.000đ
const regularStr = regular ? regular.toLocaleString('vi-VN').replace(/,/g, '.') + 'đ' : '';

// build/data.json để lib/post-reel.mjs dựng caption + comment (tái dùng lib/caption.mjs).
fs.mkdirSync(path.join(root, 'build'), { recursive: true });
fs.writeFileSync(path.join(root, 'build', 'data.json'), JSON.stringify({
  name: product.name,
  price: (priceIsFrom ? 'chỉ từ ' : '') + priceStr,
  regularPrice: regularStr,
  onSale,
  permalink: product.url,
}, null, 2));

// --- schema cho phần sáng tạo Claude trả về ---------------------------------
const SCHEMA = {
  type: 'object', additionalProperties: false,
  required: ['title', 'format', 'scenes', 'price_scene_index', 'caption'],
  properties: {
    title: { type: 'string' },
    format: { enum: ['hook', 'premium', 'unbox', 'threads'] },
    caption: { type: 'string' },
    scenes: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false,
        required: ['role', 'text', 'duration_sec', 'headline', 'headline_em', 'image'],
        properties: {
          role: { enum: ['hook', 'body', 'proof', 'price', 'cta'] },
          text: { type: 'string' },
          duration_sec: { type: 'number' },
          headline: { type: 'string' },
          headline_em: { type: 'string' },
          image: { type: 'integer' },
        },
      },
    },
    price_scene_index: { type: 'integer' },
    price_label: { type: 'string' },
  },
};

function buildPrompt(extraFix) {
  return `Bạn là copywriter reel quảng cáo của lucas.vn (phụ kiện Apple/công nghệ chính hãng, thương hiệu "Lucas Combo", giọng thẳng, hiểu chuyện, KHÔNG nổ).

QUY TẮC BIÊN TẬP (tuân thủ tuyệt đối):
${editorial}

SẢN PHẨM (dữ liệu THẬT — không bịa thêm thông số):
- Tên: ${product.name}
- Giá bán: ${priceStr}${onSale ? ` (giá gốc ${regularStr}, đang giảm ${discount}%)` : ''}
- price_is_from: ${priceIsFrom} ${priceIsFrom ? '(BẮT BUỘC câu giá có "chỉ từ")' : ''}
- Mô tả chính hãng: ${desc || '(không có)'}

RÀNG BUỘC KỸ THUẬT (validator chặn cứng, sai là hỏng):
- 5–7 cảnh. Cảnh ĐẦU role "hook", cảnh CUỐI role "cta". ĐÚNG 1 hook và ĐÚNG 1 cta. Có ĐÚNG 1 cảnh "price".
- Mỗi cảnh: text 4–16 TỪ. Hook TỐI ĐA 9 từ và duration_sec ≤ 3.5.
  (9 từ là trần thật: 9/3.2 + 0.5 = 3.31s, vừa khít 3.5s. Hook 10 từ trở lên là
   KHÔNG THỂ vừa đủ thời gian đọc vừa dưới 3.5s — đừng viết dài hơn.)
- duration_sec mỗi cảnh: đủ để đọc = (số từ / 3.2) + 0.5 trở lên, và trong khoảng 2.0–5.0. Tổng 18–32 giây.
- Cảnh "price" đặt ở khoảng 60–70% (gần cuối, trước cta). price_scene_index = chỉ số (0-based) của cảnh price.
- Câu ở cảnh price PHẢI chứa đúng chuỗi giá "${priceStr}"${onSale ? ` và có thể nhắc "${discount}%"` : ''}${priceIsFrom ? ' và PHẢI có cụm "chỉ từ"' : ''}. KHÔNG viết số giá khác.
- price_label: ${onSale ? `"GIẢM ${discount}%"` : '"CHÍNH HÃNG"'}.
- Không dùng từ cấm (cực kỳ, siêu phẩm, đỉnh cao, số lượng có hạn, nhanh tay kẻo hết...). Không mở hook bằng "Xin chào", "Bạn có biết".

CAPTION FACEBOOK (field "caption") — GIẬT TÍT, đừng hiền:
- Mở bằng câu hook/gây tò mò mạnh (có thể chính là câu hook, thêm 1 emoji hợp cảm xúc).
- 2–4 dòng ngắn: nỗi lo + giải pháp + điểm mạnh thật + giá (${priceStr}${onSale ? `, giảm ${discount}%` : ''}).
- TUYỆT ĐỐI KHÔNG để link trong caption (Facebook bóp reach). Kết bằng: "Link đặt hàng ở bình luận đầu tiên 👇".
- Thêm 4–6 hashtag cuối (gồm #LucasCombo #chinhhang + vài hashtag hợp sản phẩm).
- Giọng Lucas: thẳng, hiểu chuyện, không nổ, không "cực kỳ/siêu phẩm".

SỰ THẬT — TUYỆT ĐỐI KHÔNG BỊA:
- Chỉ dùng con số/thông số CÓ TRONG tên hoặc mô tả sản phẩm ở trên. KHÔNG tự chế số cổng, số watt, độ dài, dung lượng, số thiết bị... nếu dữ liệu không nói rõ.
- Nếu không chắc con số, mô tả định tính ("nhiều cổng", "sạc nhanh") thay vì bịa số cụ thể.
- Không "làm tròn cho oách" (vd ghi "6 cổng" khi chỉ có 3). Sai một con số là quảng cáo sai.

TIÊU ĐỀ TRÊN HÌNH (field "headline" từng cảnh) — chữ lớn ngay dưới ảnh, người xem tắt tiếng đọc cái này trước:
- Cảnh hook: headline = câu hook, có thể rút gọn, tối đa 8 từ / 44 ký tự.
- Cảnh body/proof/cta: 2–5 từ, tối đa 28 ký tự, nói đúng ý chính của câu cảnh đó (vd "MagSafe 15W", "Mở phẳng 180°", "Sạc cùng lúc 3 thiết bị", "Đặt tại lucas.vn").
- Cảnh price: headline để trống "" (hình tự hiện khối giá lấy từ web).
- Con số trong headline phải có sẵn trong text cảnh đó hoặc trong tên/mô tả sản phẩm. Không thêm số mới.
- Không dùng "siêu", "nhất", "số 1", "hàng đầu", không viết HOA toàn bộ, không dấu chấm cuối.
- headline_em: một cụm nằm NGUYÊN VĂN trong headline để tô xanh (thường là con số hoặc ý mạnh nhất). Không cần thì để "".

CHỌN ẢNH (field "image" từng cảnh = số thứ tự ảnh):
${THUMBS.length
    ? `- Ảnh sản phẩm thật đính kèm phía trên, đánh số "Ảnh 0", "Ảnh 1"... Chọn ảnh THỂ HIỆN ĐÚNG điều câu cảnh đó nói (nói sạc Apple Watch thì chọn ảnh có Apple Watch, nói ngăn laptop thì chọn ảnh mở ngăn laptop).
- Hai cảnh liền nhau KHÔNG dùng cùng một ảnh. Đủ ảnh thì mỗi ảnh chỉ dùng một lần.
- Hook chọn ảnh rõ sản phẩm, bắt mắt. Cảnh price chọn ảnh chụp sản phẩm rõ nhất.
- Hạn chế ảnh có nhiều chữ quảng cáo tiếng nước ngoài, ảnh mờ hoặc ảnh chỉ có hộp.
- Chỉ dùng số của ảnh có trong danh sách: ${THUMBS.map((t) => t.i).join(', ')}.`
    : `- Không xem được ảnh: cảnh thứ k dùng image = k.`}
${extraFix ? `\nSỬA LỖI validator lần trước:\n${extraFix}\n` : ''}
Chỉ trả JSON đúng schema, không thêm gì khác.`;
}

// Schema JSON không giới hạn được số phần tử mảng (structured outputs không hỗ
// trợ maxItems), nên chặn kiểu "sinh loạn" ở đây — đã từng gặp hook.lines bị
// nhồi hàng trăm phần tử " " làm tràn max_tokens và cắt đứt JSON.
function sanitizeCreative(c) {
  // Tiêu đề trên hình: bỏ khoảng trắng thừa và dấu chấm cuối; headline_em phải nằm
  // nguyên văn trong headline, không thì bỏ tô màu (đỡ một lượt validator báo lỗi).
  for (const s of c?.scenes || []) {
    s.headline = String(s.headline ?? '').replace(/\s+/g, ' ').trim().replace(/[.。]+$/, '');
    s.headline_em = String(s.headline_em ?? '').trim();
    if (s.headline_em && !s.headline.includes(s.headline_em)) s.headline_em = '';
  }
  return c;
}

// Nội dung gửi Claude: ảnh thu nhỏ (có nhãn "Ảnh i") rồi tới lời dặn.
function userContent(extraFix) {
  const blocks = [];
  for (const t of THUMBS) {
    blocks.push({ type: 'text', text: `Ảnh ${t.i}:` });
    blocks.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: t.data } });
  }
  blocks.push({ type: 'text', text: buildPrompt(extraFix) });
  return blocks;
}

// Ảnh cho từng cảnh theo lựa chọn của Claude. Số ngoài danh sách thì quay về
// chọn theo vòng; hai cảnh liền nhau trùng ảnh thì đổi sang ảnh chưa dùng.
function pickImages(scenes) {
  const ok = new Set(THUMBS.map((t) => t.i));
  const okList = [...ok];
  const used = new Set();
  return scenes.map((s, i, arr) => {
    const valid = Number.isInteger(s.image) && (ok.size ? ok.has(s.image) : s.image >= 0 && s.image < images.length);
    let k = valid ? s.image : (ok.size ? okList[i % okList.length] : i % images.length);
    const prev = i ? arr[i - 1]._img : -1;
    if (k === prev && images.length > 1) {
      const pool = (ok.size ? [...ok] : images.map((_, j) => j)).filter((j) => j !== prev);
      k = pool.find((j) => !used.has(j)) ?? pool[0];
    }
    s._img = k;
    used.add(k);
    return images[k];
  });
}

async function askClaude(extraFix) {
  // Opus 5.5: thinking luôn bật và tính vào max_tokens -> nâng trần 8000 -> 16000.
  // effort "low" giữ phần nghĩ ngắn (gần cách chạy cũ trên Opus 4.8, rẻ hơn).
  // fallbacks "default": bộ lọc an toàn từ chối nhầm thì API tự chạy lại trên model dự phòng.
  const body = {
    model: MODEL, max_tokens: 16000,
    output_config: { effort: 'low', format: { type: 'json_schema', schema: SCHEMA } },
    fallbacks: 'default',
    messages: [{ role: 'user', content: userContent(extraFix) }],
  };
  const r = await fetch(API, {
    method: 'POST',
    headers: { 'x-api-key': KEY, 'anthropic-version': '2023-06-01', 'anthropic-beta': 'server-side-fallback-2026-07-01', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`Anthropic HTTP ${r.status}: ${(await r.text()).slice(0, 300)}`);
  const j = await r.json();
  // Phân biệt "bị cắt vì hết token" với "JSON hỏng thật" — trước đây cả hai đều
  // rơi vào JSON.parse và báo cùng một SyntaxError khó hiểu.
  if (j.stop_reason === 'max_tokens') throw new Error('phản hồi bị cắt do chạm max_tokens, JSON không trọn vẹn');
  if (j.stop_reason === 'refusal') throw new Error(`Claude từ chối (${j.stop_details?.category || 'không rõ lý do'})`);
  const text = j.content?.find((b) => b.type === 'text')?.text;
  if (!text) throw new Error('không có text trong phản hồi');
  return sanitizeCreative(JSON.parse(text));
}

// --- lắp job hoàn chỉnh ------------------------------------------------------
function assemble(creative) {
  const jobId = new Date().toISOString().slice(0, 10) + '_' + Math.random().toString(36).slice(2, 7);
  const srcs = pickImages(creative.scenes);
  const scenes = creative.scenes.map((s, i) => {
    const scene = {
      idx: i, role: s.role, text: s.text.trim(),
      duration_sec: Math.round(s.duration_sec * 10) / 10,
      sku_ref: product.sku,
      asset: { type: 'product_image', src: srcs[i], focus: 'center' },
    };
    if (s.headline) scene.headline = s.headline;
    if (s.headline && s.headline_em) scene.headline_em = s.headline_em;
    if (i === creative.price_scene_index || s.role === 'price') {
      scene.overlay = { price_badge: true, label: (creative.price_label || (onSale ? `GIẢM ${discount}%` : 'CHÍNH HÃNG')).slice(0, 24) };
    }
    return scene;
  });
  return {
    version: 1, job_id: jobId, title: (creative.title || product.name).slice(0, 60),
    format: creative.format || 'hook', aspect: '9:16',
    brand: { bg: '#F4F5F8', accent: '#1D5BFF' },
    audio: { voice_provider: 'elevenlabs', gender: 'nu', region: 'mien_nam', speed: 1.05, bgm: 'auto', bpm: 195, ...(voiceId ? { voice_id: voiceId } : {}) },
    subtitle: { style: 'karaoke' },
    products: [product],
    scenes,
    cta: { text: 'Lucas.vn — chính hãng, bảo hành đầy đủ', url: product.url },
  };
}

// --- vòng sinh + validate + sửa ---------------------------------------------
fs.mkdirSync(path.join(root, 'jobs'), { recursive: true });
let fix = '';
for (let attempt = 1; attempt <= 3; attempt++) {
  console.log(`[gen] lần ${attempt}: hỏi Claude…`);
  let file = null;
  try {
    // askClaude PHẢI nằm trong try: JSON hỏng / bị cắt / API lỗi chỉ tính là
    // một lần thử hỏng, không được giết cả process khi vẫn còn lượt thử.
    const creative = await askClaude(fix);
    const job = assemble(creative);
    file = path.join(root, 'jobs', `${job.job_id}.json`);
    fs.writeFileSync(file, JSON.stringify(job, null, 2));
    execFileSync('node', [path.join(root, 'scripts', 'validate.mjs'), file], { stdio: 'pipe', encoding: 'utf8' });
    console.log(`[gen] ✔ hợp lệ: ${path.relative(root, file)}`);

    // Caption GIẬT TÍT (Claude viết) + comment link mua (lắp từ config — không để Claude bịa liên hệ).
    // post-reel.mjs sẽ dùng CAPTION_FILE/COMMENT_FILE này thay caption template hiền.
    const jobDir = path.join(root, 'jobs', job.job_id);
    fs.mkdirSync(jobDir, { recursive: true });
    const commentLines = [`Đặt hàng: ${product.url}`, ''];
    commentLines.push(onSale
      ? `Giá hiện tại ${priceStr}, giá gốc ${regularStr} (giảm ${discount}%).`
      : `Giá ${(priceIsFrom ? 'chỉ từ ' : '') + priceStr}, chính hãng.`);
    if (CONFIG.hotline) commentLines.push(`Hotline / Zalo: ${CONFIG.hotline}`);
    if (CONFIG.address) commentLines.push(CONFIG.address);
    fs.writeFileSync(path.join(jobDir, 'caption.txt'), (creative.caption || product.name).trim() + '\n');
    fs.writeFileSync(path.join(jobDir, 'comment.txt'), commentLines.join('\n') + '\n');

    console.log(job.job_id);
    if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `job=${job.job_id}\nfile=jobs/${job.job_id}.json\n`);
    process.exit(0);
  } catch (e) {
    if (file) fs.rmSync(file, { force: true });
    const out = (e.stdout || '') + (e.stderr || '');
    if (out.trim()) {
      // Lỗi từ validate.mjs — đưa nguyên văn lỗi cho Claude sửa.
      fix = out.split('\n').filter((l) => /LỖI|ERROR/.test(l)).join('\n') || out.slice(0, 500);
      console.warn(`[gen] validator báo lỗi, thử lại:\n${fix}`);
    } else {
      // Lỗi khi gọi/parse Claude — vẫn phải nhắc lại yêu cầu, nếu không lần
      // thử sau sẽ chạy với fix rỗng và dễ lặp lại đúng lỗi cũ.
      fix = `Phản hồi lần trước không dùng được (${e.message}). Trả về JSON hợp lệ, gọn, đúng schema.`;
      console.warn(`[gen] lỗi khi lấy nội dung từ Claude, thử lại: ${e.message}`);
    }
  }
}
console.error('[gen] Không tạo được scenes.json hợp lệ sau 3 lần.');
process.exit(1);
