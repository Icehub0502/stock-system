// Build small square thumbnails of the part images for the repair worksheet
// (RepairWorksheetPrintTemplate.jsx).
//
// Source: frontend/public/part-images/*.png — crops from a poster, each with a
// heading (number + Thai/English name) above the part and bullet text below,
// sometimes with scraps of the neighbouring crop. Those files are served as-is
// elsewhere and are NEVER modified here.
//
// Output: frontend/public/part-thumbs/<same name>.png — at most 240×240 (cropped
// to the part's own shape), white background, only the part itself, redrawn as a black line drawing in the
// style of frontend/src/image/repair-parts/ (the owner's chosen look: reads
// well on a black-and-white printer and uses little ink).
//
// Parts with no poster photo but a ready line drawing in repair-parts/ are
// taken from DRAWN below (only fitted onto the same white square). Parts with
// neither (engine mount, oil, filters, alignment, strut mount, bump stop, belt,
// pulley, drive-shaft boot) were drawn by hand for this shop as SVG
// line art in scripts/part-drawings/ and are listed in SVG_DRAWN.
//
// How the part is found (no hand-made crop boxes needed for most images):
//   1. mark "ink" pixels (dark or strongly coloured; light grey borders and
//      shadows are not ink)
//   2. grow the ink by a few pixels so the pieces of one object join, then
//      split it into connected blobs
//   3. drop blobs that look like text: thin bars, wide-and-short lines, the
//      solid number box beside the heading
//   4. the biggest remaining blob is the part; other big blobs close to it are
//      added too (kits with several pieces, bolt + nut). Blobs touching the
//      left/right edge are neighbouring crops and are skipped
//   5. everything outside the chosen blobs (after filling their holes) is
//      painted white, then the crop is centred on a white square
//   6. the photo becomes a drawing: dark lines where the brightness changes
//      sharply (Sobel edges) plus a little soft shading (pencil "dodge")
//
// OVERRIDES below handle images where the automatic pick is wrong.
//
// Re-runnable: overwrites part-thumbs/ each time. Usage:
//   node scripts/build_part_thumbs.js            build every image
//   node scripts/build_part_thumbs.js <name>...  build only these (file names without .png)
// A kit in COMPOSITES uses the current thumbs of its pieces: rebuild the kit
// after rebuilding any of its pieces.
const fs = require('fs');
const path = require('path');
const sharp = require('sharp');

const SRC_DIR = path.join(__dirname, '../../frontend/public/part-images');
const OUT_DIR = path.join(__dirname, '../../frontend/public/part-thumbs');
const DRAWN_DIR = path.join(__dirname, '../../frontend/src/image/repair-parts');
const SVG_DIR = path.join(__dirname, 'part-drawings');
const SIZE = 240;
const MARGIN = 14; // white space kept around the part inside the square
const WORK = SIZE * 2; // the drawing is made at 2× and scaled down for smooth lines
const EDGE_GAIN = 0.18; // lower = darker, bolder lines
const SHADE = 0.25; // 0 = outlines only, 1 = full pencil shading
const PAPER = 232; // anything lighter than this becomes white paper

// Output name -> ready-made line drawing in repair-parts/ (no poster photo exists).
const DRAWN = {
  'ลูกหมากคันชักนอก': 'tie_rod_end.png',
};

// Output name -> original SVG line drawing in scripts/part-drawings/.
const SVG_DRAWN = {
  'แท่นเครื่อง': 'engine-mount.svg',
  'น้ำมันเครื่อง': 'oil-jug.svg',
  'กรองน้ำมันเครื่อง': 'oil-filter.svg',
  'กรองอากาศ': 'air-filter.svg',
  'เครื่องตั้งศูนย์': 'wheel-aligner.svg',
  'เบ้าโช้ค': 'strut-mount.svg',
  'ยางกันกระแทกโช้ค': 'bump-stop.svg',
  'สายพาน': 'belt.svg',
  'ลูกรอกสายพาน': 'pulley.svg',
  'ยางหุ้มเพลา': 'cv-boot.svg',
  'ฝาปิดโช้ค': 'strut-cap.svg',
  'แป้นรองสปริง': 'spring-seat.svg',
  'ยางหูโช้ค': 'shock-bushes.svg',
  'สกรูกันโคลง': 'sway-link-bolt.svg',
  'ชุดซีลเก็บรั่ว': 'seal-kit.svg',
  'เฟืองคอพวงมาลัย': 'steering-coupling.svg',
};

// Kit pictures put together from the finished thumbs above (owner's request,
// Dec 2026): "โช๊ค … รวมอุปกรณ์" shows the shock WITH its fitting parts in one
// picture, "อุปกรณ์โช๊ค" shows the fitting parts alone. Each piece is
// [thumb name, left, top, width, height] on a white canvas of the given size;
// the thumb is fitted inside its box keeping its shape.
const COMPOSITES = {
  // "สกรูกันโคลง + ยางรัดกันโคลง" in one line (owner 2026-12-22): the link bolts and the clamp bush together
  'สกรูกันโคลง-ยางรัดหน้า': { size: [440, 220], pieces: [
    ['สกรูกันโคลง', 0, 10, 260, 200], ['ยางรัดกันโคลงหน้า', 270, 25, 170, 170],
  ] },
  'สกรูกันโคลง-ยางรัดหลัง': { size: [440, 220], pieces: [
    ['สกรูกันโคลง', 0, 10, 260, 200], ['ยางรัดกันโคลงหลัง', 270, 25, 170, 170],
  ] },
  'โช้คอัพหน้า-รวมอุปกรณ์': { size: [520, 260], pieces: [
    ['โช้คอัพหน้า', 0, 20, 300, 220],
    ['เบ้าโช้ค', 310, 5, 100, 120], ['ลูกปืนเบ้าโช้ค', 415, 5, 100, 120],
    ['ยางกันฝุ่นโช้ค', 310, 135, 100, 120], ['ยางกันกระแทกโช้ค', 415, 135, 100, 120],
  ] },
  'โช้คอัพหลัง-รวมอุปกรณ์': { size: [520, 260], pieces: [
    ['โช้คอัพหลัง', 0, 20, 300, 220],
    ['ยางหูโช้ค', 310, 5, 205, 120],
    ['ยางกันฝุ่นโช้ค', 310, 135, 100, 120], ['ยางกันกระแทกโช้ค', 415, 135, 100, 120],
  ] },
  'อุปกรณ์โช้ค': { size: [440, 220], pieces: [
    ['เบ้าโช้ค', 0, 0, 105, 220], ['ลูกปืนเบ้าโช้ค', 112, 0, 105, 220],
    ['ยางกันฝุ่นโช้ค', 224, 0, 105, 220], ['ยางกันกระแทกโช้ค', 336, 50, 104, 120],
  ] },
  'ยางกันฝุ่น-กันกระแทก': { size: [300, 200], pieces: [
    ['ยางกันฝุ่นโช้ค', 0, 20, 190, 160], ['ยางกันกระแทกโช้ค', 200, 30, 100, 140],
  ] },
  'อุปกรณ์โช้คหลัง': { size: [340, 220], pieces: [
    ['ยางหูโช้ค', 0, 0, 120, 220], ['ยางกันฝุ่นโช้ค', 125, 0, 105, 220],
    ['ยางกันกระแทกโช้ค', 235, 50, 105, 120],
  ] },
};

// Per-image fixes, keyed by file name without extension.
//   region: [left, top, width, height] in source pixels — ink outside this box
//           is ignored (use when bullet text sits right under the part)
//   inkMin: treat pixels darker than this (0–255, default 190) as ink — raise it
//           for light silver parts that would otherwise vanish into the paper
const OVERRIDES = {
  'กระปุกพวงมาลัย': { region: [0, 0, 296, 183] },
  'ถังพักลม': { region: [0, 0, 297, 168] },
  'หม้อลมเบรก': { region: [0, 0, 296, 191] },
};

function isInk(r, g, b, inkMin = 190) {
  const min = Math.min(r, g, b);
  const max = Math.max(r, g, b);
  return min < inkMin || max - min > 60;
}

// Square dilation (separable: horizontal then vertical pass).
function dilate(mask, w, h, radius) {
  const tmp = new Uint8Array(w * h);
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      let on = 0;
      for (let dx = -radius; dx <= radius && !on; dx += 1) {
        const xx = x + dx;
        if (xx >= 0 && xx < w && mask[y * w + xx]) on = 1;
      }
      tmp[y * w + x] = on;
    }
  }
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      let on = 0;
      for (let dy = -radius; dy <= radius && !on; dy += 1) {
        const yy = y + dy;
        if (yy >= 0 && yy < h && tmp[yy * w + x]) on = 1;
      }
      out[y * w + x] = on;
    }
  }
  return out;
}

// 8-connected component labelling. Returns { labels, blobs }.
function labelBlobs(grown, ink, w, h) {
  const labels = new Int32Array(w * h).fill(-1);
  const blobs = [];
  const stack = [];
  for (let start = 0; start < w * h; start += 1) {
    if (!grown[start] || labels[start] !== -1) continue;
    const id = blobs.length;
    const blob = { id, x0: w, y0: h, x1: -1, y1: -1, ink: 0, edges: 0 };
    labels[start] = id;
    stack.push(start);
    while (stack.length) {
      const p = stack.pop();
      const x = p % w;
      const y = (p - x) / w;
      if (x < blob.x0) blob.x0 = x;
      if (x > blob.x1) blob.x1 = x;
      if (y < blob.y0) blob.y0 = y;
      if (y > blob.y1) blob.y1 = y;
      if (ink[p]) {
        blob.ink += 1;
        // ink->paper switches along the row: dense in text, sparse in a photo
        if (x + 1 < w && !ink[p + 1]) blob.edges += 1;
      }
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          const xx = x + dx;
          const yy = y + dy;
          if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
          const q = yy * w + xx;
          if (grown[q] && labels[q] === -1) { labels[q] = id; stack.push(q); }
        }
      }
    }
    blob.w = blob.x1 - blob.x0 + 1;
    blob.h = blob.y1 - blob.y0 + 1;
    blobs.push(blob);
  }
  return { labels, blobs };
}

function looksLikeText(b, W, H) {
  if (b.h < 0.07 * H) return true; // thin header rule or a lone text line
  const fill = b.ink / (b.w * b.h);
  // The solid number box sits beside the heading, in the top half. A small
  // solid piece lower down (a nut, a kit seal) is part of the photo.
  const centreY = b.y0 + b.h / 2;
  if (b.h < 0.22 * H && b.w < 0.22 * W && fill > 0.45 && centreY < 0.5 * H) return true;
  // Letters switch between ink and paper many times per row; a photographed
  // part (even a thin bar or a coil spring) switches only a few times.
  const density = b.edges / b.h / b.w;
  if (b.h < 0.25 * H && density > 0.07) return true; // one line of text
  if (density > 0.045 && fill < 0.3) return true; // heading or bullet block (sparse ink)
  return false;
}

function pickPart(blobs, W, H) {
  const candidates = blobs.filter((b) => !looksLikeText(b, W, H));
  if (candidates.length === 0) return [];
  const seed = candidates.reduce((a, b) => (b.ink > a.ink ? b : a));
  const chosen = [seed];
  const touchesSide = (b) => b.x0 <= 1 || b.x1 >= W - 2;
  // Grow: add big-enough blobs near the current selection.
  let added = true;
  while (added) {
    added = false;
    const box = {
      x0: Math.min(...chosen.map((b) => b.x0)),
      y0: Math.min(...chosen.map((b) => b.y0)),
      x1: Math.max(...chosen.map((b) => b.x1)),
      y1: Math.max(...chosen.map((b) => b.y1)),
    };
    const reachX = 0.25 * (box.x1 - box.x0 + 1);
    const reachY = 0.25 * (box.y1 - box.y0 + 1);
    for (const b of candidates) {
      if (chosen.includes(b)) continue;
      if (b.ink < 0.04 * seed.ink) continue;
      if (touchesSide(b) && !touchesSide(seed)) continue;
      const near = b.x1 >= box.x0 - reachX && b.x0 <= box.x1 + reachX
        && b.y1 >= box.y0 - reachY && b.y0 <= box.y1 + reachY;
      if (near) { chosen.push(b); added = true; }
    }
  }
  return chosen;
}

// Keep = chosen blobs plus any holes inside them; everything else -> white.
function keepMask(labels, chosenIds, w, h, box) {
  const bw = box.x1 - box.x0 + 1;
  const bh = box.y1 - box.y0 + 1;
  const inside = new Uint8Array(bw * bh).fill(1);
  const isChosen = (x, y) => chosenIds.has(labels[(y + box.y0) * w + (x + box.x0)]);
  const stack = [];
  const seedBg = (x, y) => {
    const i = y * bw + x;
    if (inside[i] && !isChosen(x, y)) { inside[i] = 0; stack.push(i); }
  };
  for (let x = 0; x < bw; x += 1) { seedBg(x, 0); seedBg(x, bh - 1); }
  for (let y = 0; y < bh; y += 1) { seedBg(0, y); seedBg(bw - 1, y); }
  while (stack.length) {
    const i = stack.pop();
    const x = i % bw;
    const y = (i - x) / bw;
    if (x > 0) seedBg(x - 1, y);
    if (x < bw - 1) seedBg(x + 1, y);
    if (y > 0) seedBg(x, y - 1);
    if (y < bh - 1) seedBg(x, y + 1);
  }
  return inside;
}

// Fit an image inside a size×size white square (MARGIN scaled to size); PNG buffer.
async function centreOnSquare(img, size) {
  const inner = size - Math.round((MARGIN * size) / SIZE) * 2;
  const part = await img
    .flatten({ background: '#ffffff' })
    .resize(inner, inner, { fit: 'inside', kernel: 'lanczos3' })
    .png()
    .toBuffer({ resolveWithObject: true });
  return sharp({ create: { width: size, height: size, channels: 3, background: '#ffffff' } })
    .composite([{
      input: part.data,
      left: Math.round((size - part.info.width) / 2),
      top: Math.round((size - part.info.height) / 2),
    }])
    .png()
    .toBuffer();
}

// Single-band 8-bit grey pixels (sharp keeps 3 bands after greyscale() unless told).
function greyPixels(img) {
  return img.greyscale().extractChannel(0).raw().toBuffer();
}

// Photo (PNG buffer, size×size) -> line drawing pixels (size×size, 1 band).
async function toLineDrawing(pngBuffer, size) {
  const raw1 = { raw: { width: size, height: size, channels: 1 } };
  const grey = await greyPixels(sharp(pngBuffer));
  const soft = await greyPixels(sharp(grey, raw1).blur(1.2));
  const edge = new Float32Array(size * size);
  let maxEdge = 1;
  for (let y = 1; y < size - 1; y += 1) {
    for (let x = 1; x < size - 1; x += 1) {
      const p = (dx, dy) => soft[(y + dy) * size + x + dx];
      const gx = -p(-1, -1) - 2 * p(-1, 0) - p(-1, 1) + p(1, -1) + 2 * p(1, 0) + p(1, 1);
      const gy = -p(-1, -1) - 2 * p(0, -1) - p(1, -1) + p(-1, 1) + 2 * p(0, 1) + p(1, 1);
      const m = Math.hypot(gx, gy);
      edge[y * size + x] = m;
      if (m > maxEdge) maxEdge = m;
    }
  }
  // Pencil "colour dodge": grey / (1 - blurred inverse) leaves only soft shading.
  const inverse = Buffer.from(grey.map((v) => 255 - v));
  const blurredInverse = await greyPixels(sharp(inverse, raw1).blur(6));
  const out = Buffer.alloc(size * size);
  for (let i = 0; i < size * size; i += 1) {
    const line = Math.min(1, edge[i] / (maxEdge * EDGE_GAIN));
    const dodge = Math.min(255, (grey[i] * 255) / Math.max(1, 255 - blurredInverse[i]));
    const v = Math.min(255 - line * 255, 255 - (255 - dodge) * SHADE);
    out[i] = Math.max(0, Math.min(255, Math.round(v * 1.15 - 20))); // extra contrast so lines print black
  }
  return whitenPaper(out);
}

// Near-white specks -> pure white, so the paper prints clean (and PNGs stay small).
function whitenPaper(pixels) {
  for (let i = 0; i < pixels.length; i += 1) if (pixels[i] > PAPER) pixels[i] = 255;
  return pixels;
}

// Grey PNG with a small palette (line drawings need few grey levels), cropped
// to the drawing plus a thin white border: a long part (rack, drive shaft) then
// fills the worksheet's wide picture cell instead of a thin strip in a square.
async function savePng(pixels, size, file) {
  const square = await sharp(pixels, { raw: { width: size, height: size, channels: 1 } })
    .resize(SIZE, SIZE, { kernel: 'lanczos3' })
    .png()
    .toBuffer();
  return sharp(square)
    .trim({ background: '#ffffff', threshold: 12 })
    .extend({ top: 6, bottom: 6, left: 6, right: 6, background: '#ffffff' })
    .png({ compressionLevel: 9, palette: true, colours: 32 })
    .toFile(file);
}

async function buildDrawn(name, srcPath) {
  // SVGs are rasterised at a high density so the lines stay sharp after scaling.
  const input = srcPath.endsWith('.svg')
    ? sharp(await sharp(srcPath, { density: 192 }).flatten({ background: '#ffffff' })
      .trim({ background: '#ffffff', threshold: 12 }).png().toBuffer())
    : sharp(srcPath);
  const square = await centreOnSquare(input, SIZE);
  const pixels = whitenPaper(await greyPixels(sharp(square)));
  await savePng(pixels, SIZE, path.join(OUT_DIR, `${name}.png`));
}

async function buildComposite(name, { size: [W, H], pieces }) {
  const layers = await Promise.all(pieces.map(async ([thumb, left, top, w, h]) => {
    const fitted = await sharp(path.join(OUT_DIR, `${thumb}.png`))
      .flatten({ background: '#ffffff' })
      .resize(w, h, { fit: 'contain', background: '#ffffff', kernel: 'lanczos3' })
      .png()
      .toBuffer();
    return { input: fitted, left, top };
  }));
  const sheet = await sharp({ create: { width: W, height: H, channels: 3, background: '#ffffff' } })
    .composite(layers)
    .greyscale()
    .png()
    .toBuffer();
  return sharp(sheet)
    .trim({ background: '#ffffff', threshold: 12 })
    .extend({ top: 6, bottom: 6, left: 6, right: 6, background: '#ffffff' })
    .png({ compressionLevel: 9, palette: true, colours: 32 })
    .toFile(path.join(OUT_DIR, `${name}.png`));
}

async function buildOne(file) {
  const name = path.basename(file, path.extname(file));
  const { data, info } = await sharp(path.join(SRC_DIR, file))
    .flatten({ background: '#ffffff' })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const fix = OVERRIDES[name] || {};
  const W = info.width;
  const H = info.height;
  const ink = new Uint8Array(W * H);
  for (let i = 0; i < W * H; i += 1) {
    ink[i] = isInk(data[i * 3], data[i * 3 + 1], data[i * 3 + 2], fix.inkMin) ? 1 : 0;
  }
  if (fix.region) {
    const [rx, ry, rw, rh] = fix.region;
    for (let y = 0; y < H; y += 1) {
      for (let x = 0; x < W; x += 1) {
        if (x < rx || y < ry || x >= rx + rw || y >= ry + rh) ink[y * W + x] = 0;
      }
    }
  }
  const grown = dilate(ink, W, H, 2);
  const { labels, blobs } = labelBlobs(grown, ink, W, H);
  const chosen = pickPart(blobs, W, H);
  if (chosen.length === 0) return { name, ok: false, reason: 'no part found' };

  const box = {
    x0: Math.min(...chosen.map((b) => b.x0)),
    y0: Math.min(...chosen.map((b) => b.y0)),
    x1: Math.max(...chosen.map((b) => b.x1)),
    y1: Math.max(...chosen.map((b) => b.y1)),
  };
  const bw = box.x1 - box.x0 + 1;
  const bh = box.y1 - box.y0 + 1;
  const inside = keepMask(labels, new Set(chosen.map((b) => b.id)), W, H, box);
  const crop = Buffer.alloc(bw * bh * 3, 255);
  for (let y = 0; y < bh; y += 1) {
    for (let x = 0; x < bw; x += 1) {
      if (!inside[y * bw + x]) continue;
      const s = ((y + box.y0) * W + (x + box.x0)) * 3;
      // The poster's light-grey backdrop around the part would draw a faint
      // frame where it meets the white paper; treat it as paper.
      if (Math.min(data[s], data[s + 1], data[s + 2]) > 222) continue;
      const d = (y * bw + x) * 3;
      crop[d] = data[s]; crop[d + 1] = data[s + 1]; crop[d + 2] = data[s + 2];
    }
  }
  const square = await centreOnSquare(
    sharp(crop, { raw: { width: bw, height: bh, channels: 3 } }),
    WORK,
  );
  const drawing = await toLineDrawing(square, WORK);
  await savePng(drawing, WORK, path.join(OUT_DIR, `${name}.png`));
  // Part size relative to its source picture — small values mean the part was tiny there.
  const partShare = (bw * bh) / (W * H);
  return { name, ok: true, src: `${W}x${H}`, part: `${bw}x${bh}`, share: partShare, pieces: chosen.length };
}

(async () => {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const only = process.argv.slice(2);
  const files = fs.readdirSync(SRC_DIR)
    .filter((f) => /\.png$/i.test(f))
    .filter((f) => only.length === 0 || only.includes(path.basename(f, '.png')))
    .sort();
  let failed = 0;
  for (const file of files) {
    try {
      const r = await buildOne(file);
      if (!r.ok) { failed += 1; console.log(`✗ ${r.name}: ${r.reason}`); continue; }
      const warn = r.share < 0.12 ? '  ⚠ ชิ้นเล็กในรูปต้นฉบับ' : '';
      console.log(`✓ ${r.name}  ${r.src} -> part ${r.part} (${r.pieces} ชิ้น)${warn}`);
    } catch (err) {
      failed += 1;
      console.log(`✗ ${file}: ${err.message}`);
    }
  }
  const sources = {};
  Object.keys(DRAWN).forEach((n) => { sources[n] = path.join(DRAWN_DIR, DRAWN[n]); });
  Object.keys(SVG_DRAWN).forEach((n) => { sources[n] = path.join(SVG_DIR, SVG_DRAWN[n]); });
  const drawn = Object.keys(sources).filter((n) => only.length === 0 || only.includes(n));
  for (const name of drawn) {
    try {
      await buildDrawn(name, sources[name]);
      console.log(`✓ ${name}  (ลายเส้นสำเร็จรูปจาก ${path.basename(sources[name])})`);
    } catch (err) {
      failed += 1;
      console.log(`✗ ${name}: ${err.message}`);
    }
  }
  // Kits last: they are made from the thumbs built above.
  const kits = Object.keys(COMPOSITES).filter((n) => only.length === 0 || only.includes(n));
  for (const name of kits) {
    try {
      await buildComposite(name, COMPOSITES[name]);
      console.log(`✓ ${name}  (รูปรวม ${COMPOSITES[name].pieces.map((p) => p[0]).join(' + ')})`);
    } catch (err) {
      failed += 1;
      console.log(`✗ ${name}: ${err.message}`);
    }
  }
  const total = files.length + drawn.length + kits.length;
  console.log(`\nเสร็จ ${total - failed}/${total} รูป -> ${OUT_DIR}`);
  if (failed) process.exitCode = 1;
})();
