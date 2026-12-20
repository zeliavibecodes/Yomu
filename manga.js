// Manga mode: point the camera at a page, tap to freeze it, then tap a speech bubble and then a word.
// The photo goes to Gemini (through the Vercel relay) only to find the bubbles and read them.
// Nothing is saved: the photo stays on the phone and is dropped when you close the camera.

let api = null;              // helpers from app.js
let started = false;
let stream = null;
let frame = null;            // { url, w, h } of the frozen page
let bubbles = [];            // [{ box, text, translation, words }]
let selected = -1;
let job = 0;                 // lets an old answer be ignored after Retake or Close

const $ = (id) => document.getElementById(id);
const URL_MANGA = 'https://yomu-vercel.vercel.app/api/summary';
const hasCamera = () => !!navigator.mediaDevices?.getUserMedia && window.isSecureContext;

export function init(helpers) {
  api = helpers;
  if (started) return;
  started = true;
  $('mangaClose').addEventListener('click', close);
  $('mangaShutter').addEventListener('click', () => (frame ? retake() : snap()));
  $('mangaVideo').addEventListener('click', () => { if (!frame) snap(); });
  $('mangaFile').addEventListener('change', (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) fromFile(f); });
  $('mangaLayer').addEventListener('click', (e) => {
    const b = e.target.closest('[data-i]');
    if (b) select(+b.dataset.i); else if (selected >= 0) select(-1);
  });
  $('mangaCard').addEventListener('click', (e) => {
    const w = e.target.closest('[data-w]');
    if (w) openWord(bubbles[selected]?.words?.[+w.dataset.w]);
  });
  window.addEventListener('resize', place);
}

export async function open() {
  $('mangaScreen').hidden = false;
  document.body.classList.add('manga-open');
  reset();
  if (!hasCamera()) { fallback(); return; }
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1440 } }, audio: false });
    const v = $('mangaVideo');
    v.muted = true;
    v.srcObject = stream;
    v.hidden = false;   // reset() hid it, because there was no camera yet
    await v.play().catch(() => {});
    setTimeout(() => { if (stream && !frame && !v.videoWidth) say('The camera is on but not showing a picture. Close and reopen Yomu, then try again.'); }, 2500);
    say('Point at the page and tap the circle.');
  } catch (e) {
    fallback(e && e.name === 'NotAllowedError' ? 'Camera access is off. Allow it for Yomu in Settings, or take a photo instead.' : '');
  }
}

// Plain http (such as testing on the Mac over Wi-Fi) doesn't allow the live camera. The phone's own camera still works.
function fallback(msg) {
  $('mangaVideo').hidden = true;
  $('mangaFileLabel').hidden = false;
  say(msg || 'The live view needs the online version of Yomu. Take a photo of the page instead.');
}

function close() {
  job++;
  if (stream) stream.getTracks().forEach((t) => t.stop());
  stream = null;
  $('mangaVideo').srcObject = null;
  reset();
  $('mangaScreen').hidden = true;
  document.body.classList.remove('manga-open');
  api.closeSheet();
}

function reset() {
  job++;
  frame = null; bubbles = []; selected = -1;
  $('mangaFrozen').hidden = true;
  $('mangaFrozen').removeAttribute('src');
  $('mangaLayer').innerHTML = '';
  $('mangaCard').hidden = true;
  $('mangaVideo').hidden = !stream;
  $('mangaFileLabel').hidden = true;
  $('mangaShutter').classList.remove('again');
  $('mangaShutter').setAttribute('aria-label', 'Take a picture of the page');
}

function say(msg, busy = false) {
  const s = $('mangaStatus');
  s.textContent = msg || '';
  s.hidden = !msg;
  s.classList.toggle('busy', busy);
}

function retake() {
  reset();
  say(stream ? 'Point at the page and tap the circle.' : '');
  if (!stream) fallback();
}

/* ---------- Getting the picture ---------- */

function snap() {
  const v = $('mangaVideo');
  if (!v.videoWidth) return;
  const c = shrink(v, v.videoWidth, v.videoHeight);
  found(c);
}
function fromFile(file) {
  const img = new Image();
  const url = URL.createObjectURL(file);
  img.onload = () => { const c = shrink(img, img.naturalWidth, img.naturalHeight); URL.revokeObjectURL(url); found(c); };
  img.onerror = () => { URL.revokeObjectURL(url); say('That photo couldn’t be opened.'); };
  img.src = url;
}
// Big enough to read small print, small enough to send in about a second.
function shrink(src, w, h) {
  const k = Math.min(1, 1600 / Math.max(w, h));
  const c = document.createElement('canvas');
  c.width = Math.round(w * k); c.height = Math.round(h * k);
  c.getContext('2d').drawImage(src, 0, 0, c.width, c.height);
  return c;
}

async function found(canvas) {
  const mine = ++job;
  const url = canvas.toDataURL('image/jpeg', 0.8);
  frame = { url, w: canvas.width, h: canvas.height };
  const img = $('mangaFrozen');
  img.src = url; img.hidden = false;
  $('mangaVideo').hidden = true;
  $('mangaFileLabel').hidden = true;
  $('mangaShutter').classList.add('again');
  $('mangaShutter').setAttribute('aria-label', 'Take another picture');
  place();
  if (!navigator.onLine) { say('You’re offline. Reading a page needs an internet connection.'); return; }
  say('Reading the page…', true);
  try {
    const send = () => fetch(URL_MANGA, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode: 'manga', mime: 'image/jpeg', image: url.split(',')[1] }) });
    let res = await send().catch(() => null);
    // Gemini sometimes stalls for a moment: one automatic second try before giving up.
    if (mine === job && (!res || (!res.ok && res.status !== 503 && res.status !== 400))) { say('Still reading…', true); res = await send().catch(() => null); }
    if (!res) throw new Error('The page couldn’t be sent. Check your connection and try again.');
    if (res.status === 503) throw new Error('Reading pages needs a Gemini key on the Vercel relay.');
    if (!res.ok) throw new Error('The page couldn’t be read right now. Tap the square, then take the picture again.');
    const out = await res.json();
    if (mine !== job) return;
    bubbles = (out.bubbles || []).map((b) => ({ ...b, words: null }));
    if (!bubbles.length) { say('No speech found. Try again with the page flat and well lit.'); return; }
    say(bubbles.length === 1 ? 'Tap the bubble.' : 'Tap a speech bubble.');
    draw();
    split(mine);
  } catch (e) {
    if (mine === job) say(e.message || 'Something went wrong.');
  }
}

/* ---------- Bubbles on the page ---------- */

// Where the picture actually sits on screen (it is shown whole, with bars if needed).
function rect() {
  const box = $('mangaStage').getBoundingClientRect();
  const k = Math.min(box.width / frame.w, box.height / frame.h);
  const w = frame.w * k, h = frame.h * k;
  return { x: (box.width - w) / 2, y: (box.height - h) / 2, w, h };
}
function place() {
  if (!frame) return;
  const r = rect();
  const img = $('mangaFrozen');
  Object.assign(img.style, { left: r.x + 'px', top: r.y + 'px', width: r.w + 'px', height: r.h + 'px' });
  Object.assign($('mangaLayer').style, { left: r.x + 'px', top: r.y + 'px', width: r.w + 'px', height: r.h + 'px' });
}
function draw() {
  $('mangaLayer').innerHTML = bubbles.map((b, i) => {
    const [t, l, bo, ri] = b.box;
    const pad = 6;   // a little extra, so small bubbles are easy to hit
    return `<button class="mg-box${i === selected ? ' on' : ''}" data-i="${i}" aria-label="Speech bubble ${i + 1}" style="left:calc(${l / 10}% - ${pad}px);top:calc(${t / 10}% - ${pad}px);width:calc(${(ri - l) / 10}% + ${pad * 2}px);height:calc(${(bo - t) / 10}% + ${pad * 2}px)"></button>`;
  }).join('');
}

function select(i) {
  selected = i;
  draw();
  const card = $('mangaCard');
  if (i < 0) { card.hidden = true; return; }
  showCard();
  card.hidden = false;
  // Keep the card off the bubble you're reading: it goes to the top when the bubble sits in the lower half.
  const [t, , bo] = bubbles[i].box;
  card.classList.toggle('top', (t + bo) / 2 > 500);
  say('');
}

/* ---------- Words ---------- */

// Cut every bubble into words as soon as the page is read, so tapping a bubble is instant.
async function split(mine) {
  const texts = bubbles.map((b) => b.text);
  let parsed = null;
  try { parsed = await api.tokenize(texts); } catch {}
  if (mine !== job) return;
  bubbles.forEach((b, i) => { b.words = parsed ? parsed[i] : []; b.parsed = !!parsed; });
  if (selected >= 0) showCard();
}

// Japanese text with a tappable span on each word the dictionary found.
function html(b) {
  if (!b.words) return `<p class="mg-jp mg-wait">${api.esc(b.text)}</p>`;
  let out = '', pos = 0;
  b.words.forEach((t, n) => {
    if (t.start < pos) return;
    out += api.esc(b.text.slice(pos, t.start));
    let inner = '', p = t.start;
    for (const r of t.rubies || []) {
      if (r.start < p || r.end > t.end) continue;
      inner += api.esc(b.text.slice(p, r.start)) + `<ruby>${api.esc(b.text.slice(r.start, r.end))}<rt>${api.esc(r.text)}</rt></ruby>`;
      p = r.end;
    }
    inner += api.esc(b.text.slice(p, t.end));
    out += `<span class="mg-w" data-w="${n}">${inner}</span>`;
    pos = t.end;
  });
  return `<p class="mg-jp">${out + api.esc(b.text.slice(pos))}</p>`;
}
function showCard() {
  const b = bubbles[selected];
  if (!b) return;
  const note = b.parsed === false ? '<p class="mg-note">Word lookups need your jpdb key or the offline dictionary (Settings).</p>' : '';
  $('mangaCard').innerHTML = `<div class="mg-count">${selected + 1} of ${bubbles.length}</div>${html(b)}<p class="mg-en">${api.esc(b.translation)}</p>${note}`;
}

function openWord(t) {
  const v = t && api.vocab.get(t.key);
  if (!v) return;
  $('mgSpelling').textContent = v.spelling;
  $('mgReading').textContent = v.reading && v.reading !== v.spelling ? v.reading : '';
  $('mgMeanings').innerHTML = v.meanings.length
    ? v.meanings.slice(0, 5).map((m) => `<li>${api.esc(m.g.join('; '))}${m.pos?.length ? `<span class="pos">${api.esc(m.pos.join(', '))}</span>` : ''}</li>`).join('')
    : '<li>No dictionary entry for this one.</li>';
  api.openSheet('mangaWordSheet');
}
