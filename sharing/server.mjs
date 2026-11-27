import { createServer } from 'node:http';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';

const MAX_UPLOAD = 64 * 1024 * 1024;
const DAY = 24 * 60 * 60 * 1000;
const directory = resolve(process.env.MEMORA_SHARE_DIR || 'memora-share-data');
const base = new URL(process.env.MEMORA_PUBLIC_URL || 'https://memora-sharing.onrender.com');
if (!base.pathname.endsWith('/')) base.pathname += '/';
const prefix = base.pathname;
const secret = process.env.MEMORA_UPLOAD_TOKEN;
if (!secret || secret.length < 32) throw new Error(8936dacdc1ae2fe18ddb5ee7825f9298');
const hash = value => createHash('sha256').update(value).digest();
const expected = hash('Bearer ' + secret);
const sessionPattern = /^([0-9]{13})-([a-f0-9]{48})$/;
const combinedMotionFile = 'motion-photo.mp4';
const motionPattern = /^motion-photo-([1-9][0-9]?)\.mp4$/;
const files = {
  'memora-print.png': 'image/png',
  'memora-animation.gif': 'image/gif'
};
let writing = false;

await mkdir(directory, { recursive: true, mode: 0o700 });

async function cleanExpired() {
  const now = Date.now();
  for (const name of await readdir(directory)) {
    const match = sessionPattern.exec(name.replace(/^\.pending-/, ''));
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
    const receipt = form.get('receipt');
    const gif = form.get('gif');
    const clips = form.getAll('motion');
    const combined = form.get('motion_layout') === 'combined';
    const valid = (file, type) => file instanceof File && file.size > 0 && file.type === type;
    if (!valid(receipt, 'image/png') || !valid(gif, 'image/gif') ||
        clips.length < 1 || clips.length > 16 || (combined && clips.length !== 1) ||
        !clips.every(clip => valid(clip, 'video/mp4') && motionPattern.test(clip.name)) ||
        new Set(clips.map(clip => clip.name)).size !== clips.length) {
      return reply(response, 400, { error: 'Invalid session files.' });
    }

    const id = Date.now() + '-' + randomBytes(24).toString('hex');
    staging = join(directory, '.pending-' + id);
    await mkdir(staging, { mode: 0o700 });
    const namedFiles = [['memora-print.png', receipt], ['memora-animation.gif', gif]];
    clips.forEach(clip => namedFiles.push([combined ? combinedMotionFile : clip.name, clip]));
    for (const [name, file] of namedFiles) {
      await writeFile(join(staging, name), Buffer.from(await file.arrayBuffer()), { mode: 0o600 });
    }
    await rename(staging, join(directory, id));
    staging = undefined;
    reply(response, 201, { url: new URL('session/' + id + '/', base).href });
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
  const combined = assets.includes(combinedMotionFile);
  const clips = assets.filter(file => motionPattern.test(file))
    .sort((a, b) => Number(motionPattern.exec(a)[1]) - Number(motionPattern.exec(b)[1]));
  response.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'"
  });
  response.end(request.method === 'HEAD' ? undefined : `<!doctype html><html lang="en"><meta charset="utf-8">
    <meta name="viewport" content="width=device-width,initial-scale=1"><title>MEMORA · Your photos</title>
    <style>body{margin:0;background:#f8f5eb;color:#171717;font:16px system-ui}
    main{max-width:36rem;margin:auto;padding:1.75rem}h1,h2{font-family:Georgia,serif}
    a{display:inline-block;color:white;background:#171717;padding:.8rem 1rem;margin:.3rem .3rem .3rem 0;border-radius:.4rem}
    img,video{display:block;max-width:100%;max-height:55vh;margin:.7rem 0;border-radius:.35rem} article{margin:1.5rem 0}</style>
    <main><h1>MEMORA</h1><p>Your photos are available for 24 hours.</p>
    <img src="memora-print.png" alt="Your finished print layout">
    <a href="memora-print.png?download">Download print</a>
    <h2>Animated GIF</h2>
    <img src="memora-animation.gif" alt="Animated GIF of your photo session">
    <a href="memora-animation.gif?download">Download GIF</a>
    ${combined ? `<h2>Motion Photo</h2>
    <video src="${combinedMotionFile}" controls playsinline muted preload="metadata"></video>
    <a href="${combinedMotionFile}?download">Download MP4</a>` : `<h2>Motion Photos</h2>${clips.map(file => `<article><h3>Photo ${motionPattern.exec(file)[1]}</h3>
    <video src="${file}" controls playsinline muted preload="metadata"></video><a href="${file}?download">Download MP4</a></article>`).join('')}`}
    </main></html>`);
}

createServer({ requestTimeout: 70000 }, (request, response) => {
  handle(request, response).catch(error => {
    if (response.headersSent) return response.destroy();
    if (error.code === 'ENOENT') return reply(response, 404, { error: 'This photo session is unavailable.' });
    console.error(error);
    reply(response, 500, { error: 'The download service could not complete the request.' });
  });
}).listen(Number(process.env.PORT || 8787), process.env.HOST || '127.0.0.1');
