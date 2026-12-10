import { createServer } from 'node:http';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';

const MAX_UPLOAD = 64 * 1024 * 1024;
const DAY = 24 * 60 * 60 * 1000;
const directory = resolve(process.env.MEMORA_SHARE_DIR || 'memora-share-data');
const base = new URL(process.env.MEMORA_PUBLIC_URL || 'https://memora-sharing.onrender.com');
if (!base.pathname.endsWith('/')) base.pathname += '/';
const prefix = base.pathname;
const secret = process.env.MEMORA_UPLOAD_TOKEN;
if (!secret || secret.length < 32) throw new Error('MEMORA_UPLOAD_TOKEN must be at least 32 characters');
const hash = value => createHash('sha256').update(value).digest();
const expected = hash('Bearer ' + secret);
const sessionPattern = /^([0-9]{13})-([a-f0-9]{48})$/;
const combinedMotionFile = 'motion-photo.mp4';
const motionPattern = /^motion-photo-([1-9][0-9]?).mp4$/;
const files = {
'memora-print.png': 'image/png',
'memora-animation.gif': 'image/gif'
};
const reservedAssets = {
receipt: ['memora-print.png', 'image/png'],
gif: ['memora-animation.gif', 'image/gif'],
motion: [combinedMotionFile, 'video/mp4']
};
let writing = false;

await mkdir(directory, { recursive: true, mode: 0o700 });

async function cleanExpired() {
const now = Date.now();
for (const name of await readdir(directory)) {
const match = sessionPattern.exec(name.replace(/^.pending-/, ''));
if (match && now - Number(match[1]) >= DAY) {
await rm(join(directory, name), { recursive: true, force: true });
}
}
}
await cleanExpired();
setInterval(() => cleanExpired().catch(console.error), 15 * 60 * 1000).unref();

function reply(response, status, message) {
response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
response.end(JSON.stringify(message));
}

async function reserve(request, response) {
request.resume();
if (!timingSafeEqual(expected, hash(request.headers.authorization || ''))) {
return reply(response, 401, { error: 'Upload authorization required.' });
}
const mode = request.headers['x-memora-motion'];
if (!['0','1','2'].includes(mode)) {
return reply(response, 400, { error: 'Invalid download reservation.' });
}
const id = Date.now() + '-' + randomBytes(24).toString('hex');
const staging = join(directory, '.pending-' + id);
await mkdir(staging, { mode: 0o700 });
try {
await writeFile(join(staging, '.reservation'), mode, {mode:0o600});
await writeFile(join(staging, '.processing'), '', {mode:0o600});
await rename(staging, join(directory, id));
} finally {
await rm(staging, {recursive:true, force:true});
}
return reply(response, 201, { session:id, url:new URL('session/' + id + '/', base).href });
}

async function storeReservedAsset(response, form) {
const id = form.get('session');
const session = typeof id === 'string' && sessionPattern.exec(id);
if (!session || Date.now() - Number(session[1]) >= DAY) {
return reply(response, 400, {error:'Invalid download session.'});
}
const folder = join(directory, id);
let mode = await readFile(join(folder, '.reservation'), 'utf8');
const kind = form.get('kind');
if (kind === 'failed') {
// If a response was lost after the asset landed, keep the completed page.
const stored = await readdir(folder);
if (stored.includes('.processing')) {
await writeFile(join(folder, '.upload-failed'), '', {mode:0o600});
await rm(join(folder, '.processing'), {force:true});
}
return reply(response, 200, {ok:true});
}
if (!Object.hasOwn(reservedAssets, kind) || (kind === 'motion' && !['1','2'].includes(mode)) || (mode === '2' && kind !== 'motion')) {
return reply(response, 400, {error:'Invalid download asset.'});
}
const [name, type] = reservedAssets[kind];
const value = form.get('asset');
if (!(value instanceof File) || !value.size || value.type !== type) {
return reply(response, 400, {error:'Invalid asset data.'});
}
// Backward compatibility: 3.4.27 sends an explicitly named Flipbook MP4 under mode 1.
if (mode === '1' && kind === 'motion' && value.name === 'flipbook.mp4') {
 const existing = await readdir(folder);
 if (existing.includes('memora-print.png') || existing.includes('memora-animation.gif')) return reply(response, 400, {error:'Conflicting session assets.'});
 await writeFile(join(folder, '.reservation'), '2', {mode:0o600});
 mode = '2';
}
const pending = join(folder, '.' + name + '.pending');
try {
await writeFile(pending, Buffer.from(await value.arrayBuffer()), {mode:0o600});
await rename(pending, join(folder, name));
} finally {
await rm(pending, {force:true});
}
const required = mode === '2' ? ['motion'] : mode === '1' ? ['receipt','gif','motion'] : ['receipt','gif'];
const stored = await readdir(folder);
if (required.every(key=>stored.includes(reservedAssets[key][0]))) {
await rm(join(folder, '.upload-failed'), {force:true});
await rm(join(folder, '.processing'), {force:true});
}
return reply(response, 200, {ok:true});
}

async function upload(request, response) {
if (!timingSafeEqual(expected, hash(request.headers.authorization || ''))) {
request.resume();
return reply(response, 401, { error: 'Upload authorization required.' });
}
if (writing) {
request.resume();
return reply(response, 503, { error: 'An upload is in progress. Please retry.' });
}
writing = true;
let staging;
try {
const contentType = request.headers['content-type'] || '';
if (!contentType.startsWith('multipart/form-data;')) return reply(response, 415, { error: 'Expected multipart upload.' });
const buffers = [];
let size = 0;
for await (const chunk of request.iterator({ destroyOnReturn: false })) {
size += chunk.length;
if (size > MAX_UPLOAD) {
request.resume();
return reply(response, 413, { error: 'The session exceeds 64 MiB.' });
}
buffers.push(chunk);
}
const form = await new Response(Buffer.concat(buffers), {
headers: { 'Content-Type': contentType }
}).formData();
if (form.get('stage') === 'reserved') return await storeReservedAsset(response, form);
const receipt = form.get('receipt');
const gif = form.get('gif');
const clips = form.getAll('motion');
const stage = form.get('stage');
const combined = form.get('motion_layout') === 'combined';
const valid = (file, type) => file instanceof File && file.size > 0 && file.type === type;
const validClips = clips.length <= 16 && (!combined || clips.length <= 1) &&
clips.every(clip => valid(clip, 'video/mp4') && motionPattern.test(clip.name)) &&
new Set(clips.map(clip => clip.name)).size === clips.length;
if (stage === 'media') {
const id = form.get('session');
const match = typeof id === 'string' && sessionPattern.exec(id);
if (!match || Date.now() - Number(match[1]) >= DAY || !valid(gif, 'image/gif') || !validClips)
return reply(response, 400, { error: 'Invalid session media.' });
const folder = join(directory, id);
await stat(join(folder, 'memora-print.png'));
const media = [['memora-animation.gif', gif], ...clips.map(clip => [combined ? combinedMotionFile : clip.name, clip])];
for (const [name, file] of media) {
const pending = join(folder, '.' + name + '.pending');
await writeFile(pending, Buffer.from(await file.arrayBuffer()), { mode: 0o600 });
await rename(pending, join(folder, name));
}
await rm(join(folder, '.processing'), {force:true});
return reply(response, 200, { url: new URL('session/' + id + '/', base).href });
}
const early = stage === 'print';
if (!valid(receipt, 'image/png') || (early ? gif !== null || clips.length > 0
: !valid(gif, 'image/gif') || !validClips || clips.length < 1)) {
return reply(response, 400, { error: 'Invalid session files.' });
}

const id = Date.now() + '-' + randomBytes(24).toString('hex');
staging = join(directory, '.pending-' + id);
await mkdir(staging, { mode: 0o700 });
const namedFiles = [['memora-print.png', receipt]];
if (gif) namedFiles.push(['memora-animation.gif', gif]);
if (early) await writeFile(join(staging, '.processing'), '', {mode:0o600});
clips.forEach(clip => namedFiles.push([combined ? combinedMotionFile : clip.name, clip]));
for (const [name, file] of namedFiles) {
  await writeFile(join(staging, name), Buffer.from(await file.arrayBuffer()), { mode: 0o600 });
}
await rename(staging, join(directory, id));
staging = undefined;
reply(response, 201, { url: new URL('session/' + id + '/', base).href, ...(early ? { session:id } : {}) });

} finally {
writing = false;
if (staging) await rm(staging, { recursive: true, force: true });
}
}

async function download(request, response, target, name, folder) {
const type = Object.hasOwn(files, name) ? files[name] : (name === combinedMotionFile || motionPattern.test(name)) ? 'video/mp4' : null;
if (!type) return reply(response, 404, { error: 'File not found.' });
const file = join(folder, name);
const { size } = await stat(file);
const headers = {
'Content-Type': type, 'Accept-Ranges': 'bytes',
'Content-Disposition': `${target.searchParams.has('download') ? 'attachment' : 'inline'}; filename="${name}"`
};
let start = 0;
let end = size - 1;
const range = request.headers.range;
if (range) {
const match = /^bytes=(\d*)-(\d*)$/.exec(range);
if (match && (match[1] || match[2])) {
if (!match[1]) start = Math.max(0, size - Number(match[2]));
else {
start = Number(match[1]);
if (match[2]) end = Math.min(end, Number(match[2]));
}
} else start = size;
if (start >= size || start > end) {
response.writeHead(416, { 'Content-Range': `bytes */${size}` });
return response.end();
}
headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
}
headers['Content-Length'] = end - start + 1;
response.writeHead(range ? 206 : 200, headers);
if (request.method === 'HEAD') return response.end();
const stream = createReadStream(file, { start, end });
stream.on('error', () => response.destroy());
response.on('close', () => stream.destroy());
stream.pipe(response);
}

async function handle(request, response) {
response.setHeader('Cache-Control', 'private, no-store');
response.setHeader('X-Content-Type-Options', 'nosniff');
response.setHeader('Referrer-Policy', 'no-referrer');
const target = new URL(request.url, base);
if (request.method === 'POST' && target.pathname === prefix + 'reserve') return reserve(request, response);
if (request.method === 'POST' && target.pathname === prefix + 'upload') return upload(request, response);
if (!['GET', 'HEAD'].includes(request.method) || !target.pathname.startsWith(prefix + 'session/')) {
return reply(response, 404, { error: 'Page not found.' });
}
const [id, name, extra] = target.pathname.slice((prefix + 'session/').length).split('/');
const session = sessionPattern.exec(id);
if (!session || extra !== undefined || Date.now() - Number(session[1]) >= DAY) {
return reply(response, 404, { error: 'This photo session has expired or is unavailable.' });
}
const folder = join(directory, id);
if (name) return download(request, response, target, name, folder);
if (name === undefined) {
response.writeHead(302, { Location: prefix + 'session/' + id + '/' });
return response.end();
}
const assets = await readdir(folder);
const processing = assets.includes('.processing');
const timedOut = Date.now() - Number(session[1]) > (assets.includes('.reservation') ? 30 : 10) * 60 * 1000;
const waiting = processing && !timedOut && !assets.includes('.upload-failed');
const combined = assets.includes(combinedMotionFile);
const mode = assets.includes('.reservation') ? await readFile(join(folder,'.reservation'),'utf8') : '';
const flipbook = mode === '2';
const clips = assets.filter(file => motionPattern.test(file))
.sort((a, b) => Number(motionPattern.exec(a)[1]) - Number(motionPattern.exec(b)[1]));
response.writeHead(200, {
'Content-Type': 'text/html; charset=utf-8',
'Content-Security-Policy': "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; frame-ancestors 'none'"
});
const card = (title, file, type, label) => `<article class="card"><h2>${title}</h2><div class="preview">${type === 'video' ? `<video src="${file}" controls playsinline muted ${flipbook ? 'loop autoplay' : ''} preload="metadata"></video>` : `<img src="${file}" alt="${title}">`}</div><a href="${file}?download"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4"/></svg>${label}</a></article>`;
const title = flipbook ? 'Your Flipbook' : 'Your photos';
const status = waiting ? `<article class="card status" role="status"><h2>${flipbook ? 'Your video is uploading' : 'Your photos are still loading'}</h2><p>Keep this page open. Downloads appear automatically as they are ready.</p></article>` : processing || assets.includes('.upload-failed') ? '<article class="card status"><h2>Some downloads are unavailable</h2><p>Ask the booth attendant to retry. You can still save any files shown below.</p><a href="./">Refresh downloads</a></article>' : '';
response.end(request.method === 'HEAD' ? undefined : `<!doctype html><html lang="en"><head><meta charset="utf-8">
${waiting ? '<meta http-equiv="refresh" content="4">' : ''}
<meta name="viewport" content="width=device-width,initial-scale=1"><title>MEMORA · ${title}</title>
<style>
@import url('https://fonts.googleapis.com/css2?family=Instrument+Serif:ital@0;1&family=Manrope:wght@400;500;600;700;800&display=swap');
:root{color-scheme:light;--background:#FCFBF9;--surface:#FFFFFF;--ink:#25201D;--muted:#75675D;--line:#E6DFD8;--accent:#C9B3A3}
*{box-sizing:border-box}body{margin:0;color:var(--ink);background:var(--background);font:16px Manrope,system-ui,sans-serif}main{width:min(72rem,100%);margin:auto;padding:clamp(1rem,4vw,3rem)}main.flip{max-width:48rem}header{margin:1rem 0 2rem}.brand{font-weight:800;font-size:2rem;letter-spacing:-.07em}.brand span{color:#AC795E}.kicker{font-size:.75rem;letter-spacing:.15em;font-weight:600}h1{font-size:clamp(2.5rem,7vw,4rem);line-height:1.05;margin:.4em 0 .2em;letter-spacing:-.045em}h2{font-size:1.25rem}header p,.card p{color:var(--muted)}.downloads{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,19rem),1fr));gap:1rem;align-items:start}.flip .downloads{grid-template-columns:1fr}.card{display:grid;gap:1rem;padding:1rem;background:var(--surface);border:1px solid var(--line);border-radius:1.25rem}.card h2,.card p{margin:0}.status{grid-column:1/-1}.preview{display:grid;place-items:center;min-height:8rem;background:var(--line);border-radius:.9rem;overflow:hidden}img,video{display:block;max-width:100%;max-height:62vh;object-fit:contain}a{display:flex;align-items:center;justify-content:center;gap:.5rem;text-decoration:none;font-weight:700;color:var(--ink);background:var(--accent);padding:.85rem 1rem;border-radius:.75rem}a:hover{background:#594238}a:focus-visible{outline:3px solid var(--ink);outline-offset:3px}

header{text-align:center;margin:clamp(1rem,5vw,3rem) 0 2.5rem}.brand{font:400 2.8rem/1 'Instrument Serif',Georgia,serif;letter-spacing:-.035em}.kicker{margin-top:.75rem;color:var(--muted);font-size:.68rem;letter-spacing:.19em}h1{font:400 clamp(3rem,7vw,5rem)/1 'Instrument Serif',Georgia,serif;letter-spacing:-.025em}header p{font-size:.88rem;line-height:1.65}.card{border-radius:.8rem;padding:clamp(1rem,2.5vw,1.4rem);gap:1rem;animation:atelierEnter .3s cubic-bezier(.22,.7,.25,1) both}.preview{background:#F2EEE9;border-radius:.55rem}.card h2{font-size:1.1rem;font-weight:700}a{background:#25201D;color:white;min-height:48px;border-radius:.55rem;transition:background .18s,transform .15s}a:hover{background:#594238}a:active{transform:scale(.98)}.status{background:#F2EEE9}.status[role=status] h2:before{content:'';display:inline-block;width:9px;height:9px;border-radius:50%;background:#AC795E;margin-right:10px;animation:atelierPulse 1.5s ease-in-out infinite}@keyframes atelierEnter{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}@keyframes atelierPulse{50%{opacity:.35}}@media(prefers-reduced-motion:reduce){*,*::before,*::after{animation:none!important;transition:none!important}}
</style></head><body><main class="${flipbook?'flip':''}"><header><div class="brand">memora<span>.</span></div><div class="kicker">MEMORA ATELIER</div><h1>${title}</h1><p>Your downloads are available for 24 hours from session creation.</p></header><section class="downloads" aria-label="Session downloads">${status}
${!flipbook && assets.includes('memora-print.png') ? card('Digital print','memora-print.png','image','Download PNG') : ''}
${!flipbook && assets.includes('memora-animation.gif') ? card('Animated GIF','memora-animation.gif','image','Download GIF') : ''}
${combined ? card(flipbook?'Flipbook video':'Motion Photo',combinedMotionFile,'video','Download MP4') : flipbook ? '' : clips.map(file=>card('Motion Photo '+motionPattern.exec(file)[1],file,'video','Download MP4')).join('')}
</section></main></body></html>`);
}

createServer({ requestTimeout: 240000 }, (request, response) => {
handle(request, response).catch(error => {
if (response.headersSent) return response.destroy();
if (error.code === 'ENOENT') return reply(response, 404, { error: 'This photo session is unavailable.' });
console.error(error);
reply(response, 500, { error: 'The download service could not complete the request.' });
});
}).listen(Number(process.env.PORT || 8787), process.env.HOST || '127.0.0.1');
