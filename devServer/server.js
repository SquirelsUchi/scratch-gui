import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';

const argv = process.argv.slice(2);
const opt = (n, d) => {
  const i = argv.indexOf(`--${n}`);
  return i === -1 ? d : argv[i + 1];
};
const dir = path.resolve(opt('dir', './library-assets'));
const port = Number(opt('port', 8099));
const fallback = opt('fallback');

const TYPES = {
  png: 'image/png',
  svg: 'image/svg+xml',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  wav: 'audio/wav',
  mp3: 'audio/mpeg'
};

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, OPTIONS',
  'access-control-allow-headers': '*'
};

function extractMd5ext(url) {
  const p = new URL(url, 'http://x').pathname;
  const m = p.match(/^\/library\/([0-9a-f]{32}\.[a-z0-9]+)?$/i) || p.match(/^\/([0-9a-f]{32}\.[a-z0-9]+)$/i);
  return m ? m[1] : null;
}

http
  .createServer(async (req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, CORS).end();
      return;
    }
    if (req.method !== 'GET') {
      res.writeHead(405, CORS).end();
      return;
    }

    const md5ext = extractMd5ext(req.url);
    if (md5ext) {
      try {
        const buf = await fs.readFile(path.join(dir, md5ext));
        const ext = md5ext.split('.').pop().toLowerCase();
        res.writeHead(200, {
          ...CORS,
          'content-type': TYPES[ext] ?? 'application/octet-stream',
          'content-length': buf.length
        });
        res.end(buf);
        console.log(`[local ] ${md5ext}`);
        return;
      } catch {}
    }

    if (fallback) {
      try {
        const r = await fetch(new URL(req.url, fallback));
        const body = Buffer.from(await r.arrayBuffer());
        res.writeHead(r.status, {
          ...CORS,
          'content-type': r.headers.get('content-type') ?? 'application/octet-stream'
        });
        res.end(body);
        console.log(`[proxy ] ${req.url} -> ${r.status}`);
        return;
      } catch (e) {
        console.log(`[proxy!] ${req.url}: ${e.message}`);
      }
    }

    res.writeHead(404, CORS).end('not found');
    console.log(`[404 ] ${req.url}`);
  })
  .listen(port, () => {
    console.log(`Мок asset-хоста: http://localhost:${port}  (папка ${dir}${fallback ? `, fallback ${fallback}` : ''})`);
  });
