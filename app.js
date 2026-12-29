{
const $ = id => document.getElementById(id);
const MAX_SOURCE = 3600; // longest side kept from each photo
let pages = [], cur = 0, flat = null, busyN = 0;

/* ---------- small helpers ---------- */
const pause = () => new Promise(r => setTimeout(r, 30));
const busy = async (text, fn) => {
  busyN++; $('busyt').textContent = text; $('busy').hidden = false; await pause();
  try { return await fn(); } finally { if (!--busyN) $('busy').hidden = true; }
};
let toastTimer;
function toast(text, action, label = 'Undo') {
  const t = $('toast'), b = t.querySelector('button');
  t.querySelector('span').textContent = text; b.hidden = !action; b.textContent = label; t.hidden = false;
  b.onclick = () => { t.hidden = true; action(); };
  clearTimeout(toastTimer); if (label === 'Undo') toastTimer = setTimeout(() => t.hidden = true, 6000);
}
const loadImage = blob => new Promise((ok, no) => {
  const u = URL.createObjectURL(blob), i = new Image();
  i.onload = () => { ok(i); setTimeout(() => URL.revokeObjectURL(u), 1000); };
  i.onerror = () => { URL.revokeObjectURL(u); no(new Error('unreadable')); };
  i.src = u;
});
function toCanvas(src, w, h) {
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  c.getContext('2d', { willReadFrequently: true }).drawImage(src, 0, 0, w, h); return c;
}
const pixels = c => c.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, c.width, c.height);
const free = c => { c.width = c.height = 0; }; // iPhones limit total canvas memory
const toBlob = (c, type, q) => new Promise((ok, no) => c.toBlob(b => b ? ok(b) : no(new Error('encode')), type, q));

/* ---------- pages kept in this browser only, so a reload doesn't lose them ---------- */
const store = (() => {
  const db = new Promise((ok, no) => {
    const r = indexedDB.open('pocket-scanner', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv'); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error);
  });
  db.catch(() => {});
  const run = async (mode, f) => { const t = (await db).transaction('kv', mode), q = f(t.objectStore('kv')); return new Promise((ok, no) => { t.oncomplete = () => ok(q && q.result); t.onerror = t.onabort = () => no(t.error); }); };
  const quiet = p => p.catch(() => undefined);
  return {
    src: p => quiet(p.src.arrayBuffer().then(buf => run('readwrite', s => s.put(buf, 'src-' + p.id)))),
    list: () => quiet(run('readwrite', s => s.put(pages.map(({ id, w, h, corners, mode, str, rot }) => ({ id, w, h, corners, mode, str, rot })), 'list'))),
    drop: id => quiet(run('readwrite', s => s.delete('src-' + id))),
    wipe: () => quiet(run('readwrite', s => s.clear())),
    async load() {
      const list = await quiet(run('readonly', s => s.get('list'))) || [], out = [];
      for (const p of list) { const b = await quiet(run('readonly', s => s.get('src-' + p.id))); if (b) out.push({ ...p, src: new Blob([b], { type: 'image/jpeg' }) }); }
      return out;
    }
  };
})();

/* ---------- finding the page ---------- */
let scanner, model;
async function findCorners(canvas) {
  // The model sees the whole photo; its rough corners are then moved onto the real edge.
  const k = Math.min(1, 1000 / Math.max(canvas.width, canvas.height));
  const small = toCanvas(canvas, Math.round(canvas.width * k), Math.round(canvas.height * k));
  try {
    model = model || Uint8Array.from(atob(window.SCAN_MODEL), c => c.charCodeAt(0));
    scanner = scanner || new scanic.Scanner();
    const r = await scanner.scan(small, { detector: 'ml', ml: { modelBytes: model, numThreads: 1, minScore: 0.5 } });
    if (!r.success || !r.corners) return null;
    const c = r.corners, rough = [c.topLeft, c.topRight, c.bottomRight, c.bottomLeft].map(p => ({ x: p.x, y: p.y }));
    return Imaging.refine(pixels(small), rough).map(p => ({ x: p.x / k, y: p.y / k }));
  } catch (e) { console.warn('Edge finding failed', e); return null; }
  finally { free(small); }
}
const whole = p => [{ x: 0, y: 0 }, { x: p.w, y: 0 }, { x: p.w, y: p.h }, { x: 0, y: p.h }];

/* ---------- turning a photo into a page ---------- */
async function addFiles(files) {
  files = [...files]; if (!files.length) return;
  let missed = 0, bad = 0, first = pages.length;
  for (let i = 0; i < files.length; i++) {
    await busy(files.length > 1 ? `Scanning ${i + 1} of ${files.length}` : 'Scanning', async () => {
      let img; try { img = await loadImage(files[i]); } catch { bad++; return; }
      const k = Math.min(1, MAX_SOURCE / Math.max(img.naturalWidth, img.naturalHeight));
      const c = toCanvas(img, Math.round(img.naturalWidth * k), Math.round(img.naturalHeight * k));
      const last = pages[pages.length - 1];
      const p = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 7), w: c.width, h: c.height, rot: 0, mode: last ? last.mode : 'scan', str: last ? last.str : 50 };
      const found = await findCorners(c);
      if (!found) missed++;
      p.corners = found || whole(p); p.src = await toBlob(c, 'image/jpeg', 0.93);
      flat = { id: p.id, img: Imaging.warp(pixels(c), p.corners) }; free(c);
      await render(p); pages.push(p); await store.src(p); await store.list();
    });
  }
  if (pages.length > first) cur = first;
  show();
  if (bad) toast(bad > 1 ? `${bad} files couldn’t be opened as photos.` : 'That file couldn’t be opened as a photo.');
  else if (missed && files.length === 1) { openCrop(); $('crophint').textContent = 'No edges found. Drag the corners.'; }
  else if (missed) toast(`Couldn’t find the edges on ${missed} of ${files.length} photos. Use Crop to set them.`);
}
async function flatten(p) {
  if (flat && flat.id === p.id) return flat.img;
  const c = toCanvas(await loadImage(p.src), p.w, p.h), img = Imaging.warp(pixels(c), p.corners);
  free(c); flat = { id: p.id, img }; return img;
}
async function draw(p) { // finished page as a canvas
  const r = Imaging.clean(await flatten(p), p.mode, p.str / 100);
  const c = document.createElement('canvas'); c.width = r.width; c.height = r.height;
  c.getContext('2d').putImageData(new ImageData(r.data, r.width, r.height), 0, 0);
  if (!p.rot) return c;
  const t = document.createElement('canvas'), odd = p.rot % 2; t.width = odd ? c.height : c.width; t.height = odd ? c.width : c.height;
  const x = t.getContext('2d'); x.translate(t.width / 2, t.height / 2); x.rotate(p.rot * Math.PI / 2); x.drawImage(c, -c.width / 2, -c.height / 2); free(c);
  return t;
}
async function render(p) {
  const c = await draw(p); p.ow = c.width; p.oh = c.height; p.out = await toBlob(c, 'image/jpeg', 0.86); free(c);
  if (p.url) URL.revokeObjectURL(p.url); p.url = URL.createObjectURL(p.out);
}
async function change(edit) {
  const p = pages[cur]; if (!p) return; edit(p);
  try { await busy('Cleaning up', () => render(p)); } catch (e) { console.error(e); toast('That page couldn’t be updated. Try again.'); }
  store.list(); show();
}

/* ---------- screens ---------- */
function show() {
  const some = pages.length > 0; $('home').hidden = some; $('edit').hidden = !some; if (!some) return;
  cur = Math.max(0, Math.min(cur, pages.length - 1)); const p = pages[cur];
  $('count').textContent = pages.length > 1 ? `Page ${cur + 1} of ${pages.length}` : '1 page';
  $('big').src = p.url;
  for (const b of document.querySelectorAll('#looks button')) b.setAttribute('aria-pressed', b.dataset.m === p.mode);
  $('str').value = p.str; $('str').disabled = p.mode === 'photo';
  $('diallabel').textContent = p.mode === 'bw' ? 'Ink weight' : 'Clean-up';
  $('left').disabled = cur === 0; $('right').disabled = cur === pages.length - 1;
  $('strip').replaceChildren(...pages.map((q, i) => {
    const b = document.createElement('button'), im = new Image(), n = document.createElement('span');
    im.src = q.url; im.alt = ''; n.textContent = i + 1; b.append(im, n); b.setAttribute('aria-label', 'Page ' + (i + 1)); b.setAttribute('aria-current', i === cur);
    b.onclick = () => { cur = i; show(); }; return b;
  }), libButton());
}
function libButton() {
  const l = document.createElement('label'); l.className = 'btn'; l.innerHTML = '<svg class="i"><use href="#i-pic"/></svg><input class="sr" type="file" accept="image/*" multiple aria-label="Add from photos">';
  l.querySelector('input').onchange = pick; return l;
}
function pick(e) { const f = [...e.target.files]; e.target.value = ''; addFiles(f).catch(err => { console.error(err); toast('That photo couldn’t be scanned. Try again.'); show(); }); }
for (const id of ['cam1', 'lib1', 'cam2']) $(id).onchange = pick;
for (const b of document.querySelectorAll('#looks button')) b.onclick = () => change(p => p.mode = b.dataset.m);
$('str').onchange = e => change(p => p.str = +e.target.value);
$('turn').onclick = () => change(p => p.rot = (p.rot + 1) % 4);
const move = d => { const [p] = pages.splice(cur, 1); cur += d; pages.splice(cur, 0, p); store.list(); show(); };
$('left').onclick = () => move(-1); $('right').onclick = () => move(1);
$('del').onclick = () => {
  const at = cur, [p] = pages.splice(at, 1); store.list(); store.drop(p.id); show();
  toast('Page deleted', async () => { pages.splice(at, 0, p); cur = at; await store.src(p); store.list(); show(); });
};
$('clear').onclick = () => {
  const old = pages; pages = []; flat = null; store.wipe(); show();
  toast('All pages deleted', async () => { pages = old; for (const p of old) await store.src(p); store.list(); show(); });
};

/* ---------- corner editor ---------- */
let crop = null;
async function openCrop() {
  const p = pages[cur], img = await loadImage(p.src); $('crophint').textContent = 'Drag corners to the page edges';
  $('cropper').hidden = false; crop = { p, img, q: p.corners.map(c => ({ ...c })) }; layCrop();
}
function layCrop() {
  if (!crop) return; const { p, img } = crop, a = $('area'), pad = 22;
  const k = crop.k = Math.min((a.clientWidth - pad * 2) / p.w, (a.clientHeight - pad * 2) / p.h), w = p.w * k, h = p.h * k;
  const x = crop.x = (a.clientWidth - w) / 2, y = crop.y = (a.clientHeight - h) / 2, cv = $('cv'), d = Math.min(2, devicePixelRatio || 1);
  cv.width = w * d; cv.height = h * d; cv.style.cssText = `left:${x}px;top:${y}px;width:${w}px;height:${h}px`;
  cv.getContext('2d').drawImage(img, 0, 0, cv.width, cv.height);
  const ov = $('ov'); ov.style.cssText = `left:0;top:0;width:${a.clientWidth}px;height:${a.clientHeight}px`;
  if (!ov.querySelector('circle')) ['Top left', 'Top right', 'Bottom right', 'Bottom left'].forEach((name, i) => {
    const c = document.createElementNS('http://www.w3.org/2000/svg', 'circle'); c.setAttribute('r', 17); c.setAttribute('tabindex', 0); c.setAttribute('role', 'button'); c.setAttribute('aria-label', name + ' corner, use arrow keys');
    c.onkeydown = e => { const v = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key]; if (!v) return; e.preventDefault(); const s = (e.shiftKey ? 10 : 2) / crop.k; put(i, crop.q[i].x + v[0] * s, crop.q[i].y + v[1] * s); };
    ov.append(c);
  });
  outline();
}
function outline() {
  const at = crop.q.map(c => [crop.x + c.x * crop.k, crop.y + c.y * crop.k]);
  $('ov').querySelector('polygon').setAttribute('points', at.join(' '));
  $('ov').querySelectorAll('circle').forEach((c, i) => { c.setAttribute('cx', at[i][0]); c.setAttribute('cy', at[i][1]); });
}
function put(i, x, y) {
  const { p, q } = crop, n = q.slice(); n[i] = { x: Math.max(0, Math.min(p.w, x)), y: Math.max(0, Math.min(p.h, y)) };
  // Refuse shapes that cross over themselves.
  if (n.every((b, j) => { const a = n[(j + 3) % 4], c = n[(j + 1) % 4]; return (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x) > 0; })) { crop.q = n; outline(); }
}
function loupe(i, px) {
  const l = $('loupe'), c = crop.q[i], x = l.getContext('2d'), s = 60 / crop.k; l.hidden = false;
  l.style.left = px < $('area').clientWidth / 2 ? 'auto' : '0'; l.style.right = px < $('area').clientWidth / 2 ? '0' : 'auto';
  x.fillStyle = '#000'; x.fillRect(0, 0, 240, 240); x.drawImage(crop.img, c.x - s / 2, c.y - s / 2, s, s, 0, 0, 240, 240);
  x.strokeStyle = '#ff6f52'; x.lineWidth = 3; x.beginPath();
  for (const o of [crop.q[(i + 1) % 4], crop.q[(i + 3) % 4]]) { x.moveTo(120, 120); x.lineTo(120 + (o.x - c.x) * 240 / s, 120 + (o.y - c.y) * 240 / s); } x.stroke();
}
let grab = null;
$('area').onpointerdown = e => {
  if (!crop) return; const r = $('area').getBoundingClientRect(), x = (e.clientX - r.left - crop.x) / crop.k, y = (e.clientY - r.top - crop.y) / crop.k;
  const i = crop.q.map((c, j) => [Math.hypot(c.x - x, c.y - y), j]).sort((a, b) => a[0] - b[0])[0];
  if (i[0] * crop.k > 70) return; e.preventDefault(); $('area').setPointerCapture(e.pointerId);
  grab = { i: i[1], dx: crop.q[i[1]].x - x, dy: crop.q[i[1]].y - y }; loupe(grab.i, e.clientX - r.left);
};
$('area').onpointermove = e => {
  if (!grab) return; const r = $('area').getBoundingClientRect();
  put(grab.i, (e.clientX - r.left - crop.x) / crop.k + grab.dx, (e.clientY - r.top - crop.y) / crop.k + grab.dy); loupe(grab.i, e.clientX - r.left);
};
$('area').onpointerup = $('area').onpointercancel = () => { grab = null; $('loupe').hidden = true; };
const closeCrop = () => { crop = null; $('cropper').hidden = true; };
$('crop').onclick = openCrop; $('ccancel').onclick = closeCrop;
$('cfull').onclick = () => { crop.q = whole(crop.p); outline(); };
$('cauto').onclick = () => busy('Finding edges', async () => {
  const c = toCanvas(crop.img, crop.p.w, crop.p.h), q = await findCorners(c); free(c);
  if (q) { crop.q = q; outline(); } else toast('Couldn’t find the edges on this photo. Drag the corners instead.');
});
$('cok').onclick = () => { const q = crop.q; closeCrop(); flat = null; change(p => p.corners = q); };
addEventListener('resize', layCrop);

/* ---------- saving ---------- */
const val = n => document.querySelector(`input[name=${n}]:checked`).value;
function sheetState() { const f = val('fmt'); $('size').hidden = f !== 'pdf'; $('pack').hidden = f === 'pdf' || pages.length < 2; }
$('fmt').onchange = sheetState;
$('save').onclick = () => {
  if (!$('name').value) { const d = new Date(), z = n => String(n).padStart(2, '0'); $('name').value = `Scan ${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}`; }
  sheetState(); $('sheet').showModal();
};
$('nosave').onclick = () => $('sheet').close();
$('sheet').querySelector('form').onsubmit = e => { e.preventDefault(); $('dosave').click(); };
const bytes = async b => new Uint8Array(await b.arrayBuffer());
async function build() {
  const f = val('fmt'), base = $('name').value.replace(/[/\\:?%*|"<>\n]/g, '-').trim() || 'Scan';
  if (f === 'pdf') return { name: base + '.pdf', blob: Imaging.pdf(await Promise.all(pages.map(async p => ({ jpeg: await bytes(p.out), w: p.ow, h: p.oh }))), val('size') === 'a4') };
  const image = async p => { if (f === 'jpg') return p.out; const c = await draw(p), b = await toBlob(c, 'image/png'); free(c); return b; };
  if (pages.length === 1 || val('pack') === 'one') return { name: `${base}${pages.length > 1 ? ' page ' + (cur + 1) : ''}.${f}`, blob: await image(pages[cur]) };
  const files = []; for (let i = 0; i < pages.length; i++) files.push({ name: `${base} page ${i + 1}.${f}`, data: await bytes(await image(pages[i])) });
  return { name: base + '.zip', blob: Imaging.zip(files) };
}
function download(file) {
  const a = document.createElement('a'); a.href = URL.createObjectURL(file); a.download = file.name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}
async function hand(file) { // phones get the share sheet, computers get a download
  const phone = matchMedia('(pointer: coarse)').matches;
  if (!phone || !navigator.canShare || !navigator.canShare({ files: [file] })) return download(file);
  try { await navigator.share({ files: [file] }); } catch (e) {
    if (e.name === 'AbortError') return;
    // Browsers only open the share sheet right after a tap, and a big scan can take too long to prepare.
    if (e.name === 'NotAllowedError') return toast(file.name + ' is ready', () => hand(file), 'Share');
    console.error(e); download(file);
  }
}
$('dosave').onclick = async () => {
  let f; try { f = await busy('Preparing file', build); } catch (e) { console.error(e); $('sheet').close(); return toast('The file couldn’t be made. Try saving fewer pages.'); }
  $('sheet').close(); hand(new File([f.blob], f.name, { type: f.blob.type }));
};

/* ---------- pick up where this phone left off ---------- */
(async () => {
  const old = await store.load(); if (!old.length || pages.length) return;
  await busy('Opening your last scan', async () => { for (const p of old) { try { await render(p); pages.push(p); } catch (e) { console.warn(e); } } });
  show();
})();

/* ---------- work offline ---------- */
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(e => console.warn('Offline mode unavailable', e));
}
