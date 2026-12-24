import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8088);
const HOST = process.env.HOST || '0.0.0.0';
const EDIT_TOKEN = process.env.HOMEPAGE_EDIT_TOKEN || '';
const UNSPLASH_ACCESS_KEY = process.env.UNSPLASH_ACCESS_KEY || '';

const DATA_DIR = path.join(__dirname, 'data');
const DATA_WALLPAPERS_DIR = path.join(DATA_DIR, 'wallpapers');
const WALLPAPERS_DIR = path.join(__dirname, 'wallpapers');
const CACHE_BING_DIR = path.join(__dirname, 'cache', 'bing');
const CACHE_FAVICON_DIR = path.join(__dirname, 'cache', 'favicons');
const STATE_FILE = path.join(DATA_DIR, 'state.json');

for (const dir of [DATA_DIR, DATA_WALLPAPERS_DIR, WALLPAPERS_DIR, CACHE_BING_DIR, CACHE_FAVICON_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
};

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function sendError(res, status, message) {
  sendJson(res, status, { error: message });
}

function isAuthorizedWrite(req) {
  if (!EDIT_TOKEN) return true;
  const headerToken = req.headers['x-homepage-token'];
  return typeof headerToken === 'string' && headerToken === EDIT_TOKEN;
}

async function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        reject(new Error('PAYLOAD_TOO_LARGE'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sanitizeHttpUrl(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.toString();
  } catch {
    return null;
  }
}

function sanitizeState(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const out = { ...input };
  if (Array.isArray(input.shortcuts)) {
    out.shortcuts = input.shortcuts
      .filter((s) => s && typeof s === 'object')
      .map((s) => {
        const cleanUrl = sanitizeHttpUrl(s.url);
        if (!cleanUrl) return null;
        return {
          id: String(s.id || `sc-${Date.now()}`),
          name: String(s.name || '未命名').slice(0, 80),
          url: cleanUrl,
          category: String(s.category || '默认').slice(0, 40),
          color: typeof s.color === 'string' ? s.color.slice(0, 20) : '#3b82f6',
          badgeText: typeof s.badgeText === 'string' ? s.badgeText.slice(0, 6) : '',
        };
      })
      .filter(Boolean);
  }
  if (Array.isArray(input.customCategories)) {
    const seen = new Set();
    out.customCategories = input.customCategories
      .map((c) => (typeof c === 'string' ? c.trim().slice(0, 40) : ''))
      .filter((c) => c && c !== '全部' && !seen.has(c) && seen.add(c))
      .slice(0, 100);
  }
  return out;
}

const COMPRESSIBLE_EXTS = new Set(['.html', '.css', '.js', '.json', '.svg']);
const hotFileCache = new Map();

async function getHotFileEntry(fullPath, stat) {
  const cached = hotFileCache.get(fullPath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached;
  }
  const raw = await fsp.readFile(fullPath);
  const etag = `"${crypto.createHash('sha1').update(raw).digest('base64url').slice(0, 16)}"`;
  const br = zlib.brotliCompressSync(raw, {
    params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 },
  });
  const gz = zlib.gzipSync(raw, { level: 6 });
  const entry = { mtimeMs: stat.mtimeMs, size: stat.size, etag, raw, br, gz };
  hotFileCache.set(fullPath, entry);
  return entry;
}

async function serveFileSafe(req, res, baseDir, relPath, cacheControl = 'public, max-age=86400', isHead = false, extraHeaders = null) {
  const safeRel = path.normalize(relPath).replace(/^(\.\.(\/|\\|$))+/, '');
  const fullPath = path.resolve(baseDir, safeRel);
  if (!fullPath.startsWith(path.resolve(baseDir) + path.sep) && fullPath !== path.resolve(baseDir)) {
    res.writeHead(403);
    res.end(isHead ? undefined : 'Forbidden');
    return;
  }
  try {
    const stat = await fsp.stat(fullPath);
    if (!stat.isFile()) {
      res.writeHead(404);
      res.end(isHead ? undefined : 'Not Found');
      return;
    }
    const ext = path.extname(fullPath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';

    // Serve small compressible text assets from pre-compressed RAM cache with ETag/304
    if (COMPRESSIBLE_EXTS.has(ext) && stat.size <= 512 * 1024) {
      const entry = await getHotFileEntry(fullPath, stat);
      const ifNoneMatch = req && req.headers ? req.headers['if-none-match'] : '';
      const baseHeaders = {
        'Content-Type': contentType,
        'Cache-Control': cacheControl,
        ETag: entry.etag,
        Vary: 'Accept-Encoding',
        'X-Content-Type-Options': 'nosniff',
        ...(extraHeaders || {}),
      };
      if (ifNoneMatch && ifNoneMatch === entry.etag) {
        res.writeHead(304, baseHeaders);
        res.end();
        return;
      }
      const ae = (req && req.headers && req.headers['accept-encoding']) || '';
      let payload = entry.raw;
      if (ae.includes('br')) {
        payload = entry.br;
        baseHeaders['Content-Encoding'] = 'br';
      } else if (ae.includes('gzip')) {
        payload = entry.gz;
        baseHeaders['Content-Encoding'] = 'gzip';
      }
      baseHeaders['Content-Length'] = payload.length;
      res.writeHead(200, baseHeaders);
      res.end(isHead ? undefined : payload);
      return;
    }

    const etag = `W/"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
    const ifNoneMatch = req && req.headers ? req.headers['if-none-match'] : '';
    const headers = {
      'Content-Type': contentType,
      'Content-Length': stat.size,
      'Cache-Control': cacheControl,
      ETag: etag,
      'X-Content-Type-Options': 'nosniff',
      ...(extraHeaders || {}),
    };
    if (ifNoneMatch && ifNoneMatch === etag) {
      res.writeHead(304, headers);
      res.end();
      return;
    }
    res.writeHead(200, headers);
    if (isHead) {
      res.end();
      return;
    }
    fs.createReadStream(fullPath).pipe(res);
  } catch {
    res.writeHead(404);
    res.end(isHead ? undefined : 'Not Found');
  }
}

async function handleGetBing(reqUrl, res) {
  const idx = Math.max(0, Math.min(7, Number(reqUrl.searchParams.get('idx') || 0) || 0));
  const resType = reqUrl.searchParams.get('res') === '1920x1080' ? '1920x1080' : 'UHD';
  const mkt = reqUrl.searchParams.get('mkt') === 'en-US' ? 'en-US' : 'zh-CN';
  const force = reqUrl.searchParams.get('force') === '1';

  const now = new Date();
  const dayKey = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}-${String(now.getUTCDate()).padStart(2, '0')}`;
  const cacheKey = `${dayKey}_${idx}_${resType}_${mkt}`;
  const metaPath = path.join(CACHE_BING_DIR, `${cacheKey}.json`);
  const imgFilename = `${cacheKey}.jpg`;
  const imgPath = path.join(CACHE_BING_DIR, imgFilename);

  if (!force) {
    try {
      const [metaRaw, imgStat] = await Promise.all([fsp.readFile(metaPath, 'utf8'), fsp.stat(imgPath)]);
      if (imgStat.size > 1024) {
        const meta = JSON.parse(metaRaw);
        return sendJson(res, 200, meta);
      }
    } catch {
      // cache miss
    }
  }

  try {
    const apiUrl = `https://www.bing.com/HPImageArchive.aspx?format=js&idx=${idx}&n=1&mkt=${encodeURIComponent(mkt)}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    const resp = await fetch(apiUrl, {
      signal: controller.signal,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; Startpage/1.0)' },
    });
    clearTimeout(timer);
    if (!resp.ok) throw new Error(`Bing API HTTP ${resp.status}`);
    const data = await resp.json();
    const item = data?.images?.[0];
    if (!item || !item.urlbase) throw new Error('Invalid Bing API response');

    const candidateUrls = [
      `https://www.bing.com${item.urlbase}_${resType}.jpg`,
      `https://www.bing.com${item.url}`,
    ];

    let imgBuf = null;
    for (const imgUrl of candidateUrls) {
      try {
        const ic = new AbortController();
        const it = setTimeout(() => ic.abort(), 12000);
        const imgResp = await fetch(imgUrl, { signal: ic.signal });
        clearTimeout(it);
        if (imgResp.ok) {
          const arr = await imgResp.arrayBuffer();
          if (arr.byteLength > 1024) {
            imgBuf = Buffer.from(arr);
            break;
          }
        }
      } catch {
        // try next candidate
      }
    }

    if (!imgBuf) throw new Error('Failed to download Bing image');

    await fsp.writeFile(imgPath, imgBuf);
    const meta = {
      url: `/api/bing-image?file=${encodeURIComponent(imgFilename)}`,
      copyright: item.copyright || `微软 Bing 每日壁纸`,
      title: item.title || '',
      startdate: item.startdate || dayKey,
    };
    await fsp.writeFile(metaPath, JSON.stringify(meta));
    return sendJson(res, 200, meta);
  } catch (err) {
    return sendError(res, 502, `Bing fetch failed: ${err.message}`);
  }
}

async function handleGetFavicon(reqUrl, res) {
  const rawOrigin = reqUrl.searchParams.get('url');
  const cleanOrigin = sanitizeHttpUrl(rawOrigin);
  if (!cleanOrigin) {
    res.writeHead(400);
    return res.end('Invalid URL');
  }

  const parsedOrigin = new URL(cleanOrigin);
  const hash = crypto.createHash('sha256').update(parsedOrigin.origin).digest('hex').slice(0, 24);
  const binPath = path.join(CACHE_FAVICON_DIR, `${hash}.bin`);
  const metaPath = path.join(CACHE_FAVICON_DIR, `${hash}.json`);

  // Check cache (7 days for hit, 1 hour for miss)
  try {
    const meta = JSON.parse(await fsp.readFile(metaPath, 'utf8'));
    const ageMs = Date.now() - (meta.ts || 0);
    if (meta.ok && ageMs < 7 * 24 * 3600 * 1000) {
      const buf = await fsp.readFile(binPath);
      res.writeHead(200, {
        'Content-Type': meta.contentType || 'image/x-icon',
        'Content-Length': buf.length,
        'Cache-Control': 'public, max-age=604800',
        'X-Content-Type-Options': 'nosniff',
      });
      return res.end(buf);
    }
    if (!meta.ok && ageMs < 24 * 3600 * 1000) {
      res.writeHead(404, { 'Cache-Control': 'public, max-age=86400' });
      return res.end('Not Found');
    }
  } catch {
    // cache miss
  }

  const host = parsedOrigin.hostname;
  const isPrivateHost =
    host === 'localhost' ||
    /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(host);

  const candidates = [`${parsedOrigin.origin}/favicon.ico`];
  if (!isPrivateHost) {
    candidates.push(`https://www.google.com/s2/favicons?sz=64&domain_url=${encodeURIComponent(parsedOrigin.origin)}`);
    candidates.push(`https://icons.duckduckgo.com/ip3/${encodeURIComponent(host)}.ico`);
  }

  for (const candidate of candidates) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 3500);
      const resp = await fetch(candidate, {
        signal: controller.signal,
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; StartpageFavicon/1.0)' },
      });
      clearTimeout(timer);
      if (!resp.ok) continue;
      const ctype = (resp.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      if (!ctype.startsWith('image/') && ctype !== 'application/octet-stream') continue;
      const buf = Buffer.from(await resp.arrayBuffer());
      if (buf.length < 32 || buf.length > 512 * 1024) continue;

      await fsp.writeFile(binPath, buf);
      await fsp.writeFile(metaPath, JSON.stringify({ ok: true, contentType: ctype, ts: Date.now() }));
      res.writeHead(200, {
        'Content-Type': ctype || 'image/x-icon',
        'Content-Length': buf.length,
        'Cache-Control': 'public, max-age=604800',
        'X-Content-Type-Options': 'nosniff',
      });
      return res.end(buf);
    } catch {
      // try next candidate
    }
  }

  await fsp.writeFile(metaPath, JSON.stringify({ ok: false, ts: Date.now() })).catch(() => {});
  res.writeHead(404, { 'Cache-Control': 'public, max-age=86400' });
  return res.end('Not Found');
}

const SYSTEM_EXCLUDED_FS_RE = /^(?:fuse(?:\.|$)|rclone|tmpfs|devtmpfs|squashfs|efivarfs|overlay|proc|sysfs|cgroup2?|devpts|mqueue|hugetlbfs|pstore|securityfs|debugfs|tracefs|configfs|rpc_pipefs|autofs|binfmt_misc|bpf|nsfs|ramfs)/i;
const SYSTEM_ALLOWED_FS_RE = /^(?:ext[234]|xfs|btrfs|vfat|fat32|ntfs|nfs4?|zfs|f2fs|apfs)$/i;
const SYSTEM_DISK_CACHE_MS = 15000;
const SYSTEM_RESPONSE_CACHE_MS = 1500;
const SYSTEM_STATFS_TIMEOUT_MS = 2000;

let lastCpuSample = null;
let cachedDiskStats = { ts: 0, disks: [] };
let cachedSystemPayload = { ts: 0, data: null };

function unescapeMountField(str) {
  return str
    .replace(/\\040/g, ' ')
    .replace(/\\011/g, '\t')
    .replace(/\\012/g, '\n')
    .replace(/\\134/g, '\\');
}

function formatDiskLabel(mountpoint) {
  if (mountpoint === '/') return '系统盘';
  if (mountpoint === '/srv/oc/data') return '数据盘';
  if (mountpoint === '/srv/oc/amd') return 'AMD 盘';
  const base = path.posix.basename(mountpoint);
  return base || mountpoint;
}

async function readCpuTimes() {
  try {
    const raw = await fsp.readFile('/proc/stat', 'utf8');
    const firstLine = raw.split('\n', 1)[0] || '';
    const match = /^cpu\s+(.+)$/.exec(firstLine.trim());
    if (match) {
      const nums = match[1].trim().split(/\s+/).map(Number);
      const user = nums[0] || 0;
      const nice = nums[1] || 0;
      const system = nums[2] || 0;
      const idle = nums[3] || 0;
      const iowait = nums[4] || 0;
      const irq = nums[5] || 0;
      const softirq = nums[6] || 0;
      const steal = nums[7] || 0;
      const idleAll = idle + iowait;
      const total = user + nice + system + idleAll + irq + softirq + steal;
      return { idle: idleAll, total, ts: Date.now() };
    }
  } catch {
    // fallback to os.cpus()
  }
  let idle = 0;
  let total = 0;
  for (const cpu of os.cpus()) {
    idle += cpu.times.idle;
    total += cpu.times.user + cpu.times.nice + cpu.times.sys + cpu.times.idle + cpu.times.irq;
  }
  return { idle, total, ts: Date.now() };
}

async function sampleCpuPercent() {
  const nowSample = await readCpuTimes();
  let prev = lastCpuSample;
  if (!prev || nowSample.ts - prev.ts > 60000 || nowSample.total < prev.total) {
    prev = nowSample;
    await new Promise((r) => setTimeout(r, 150));
    const second = await readCpuTimes();
    lastCpuSample = second;
    const totalDelta = second.total - prev.total;
    const idleDelta = second.idle - prev.idle;
    if (totalDelta <= 0) return 0;
    return Math.max(0, Math.min(100, ((totalDelta - idleDelta) / totalDelta) * 100));
  }
  if (nowSample.ts - prev.ts < 200) {
    return cachedSystemPayload.data?.cpu?.percent ?? 0;
  }
  lastCpuSample = nowSample;
  const totalDelta = nowSample.total - prev.total;
  const idleDelta = nowSample.idle - prev.idle;
  if (totalDelta <= 0) return 0;
  return Math.max(0, Math.min(100, ((totalDelta - idleDelta) / totalDelta) * 100));
}

async function readMemoryStats() {
  try {
    const raw = await fsp.readFile('/proc/meminfo', 'utf8');
    const kv = {};
    for (const line of raw.split('\n')) {
      const m = /^([A-Za-z0-9_()]+):\s+(\d+)\s*kB/i.exec(line);
      if (m) kv[m[1]] = Number(m[2]) * 1024;
    }
    const total = kv.MemTotal || 0;
    const available = kv.MemAvailable ?? ((kv.MemFree || 0) + (kv.Buffers || 0) + (kv.Cached || 0));
    if (total > 0) {
      const used = Math.max(0, total - available);
      const swapTotal = kv.SwapTotal || 0;
      const swapFree = kv.SwapFree || 0;
      const swapUsed = Math.max(0, swapTotal - swapFree);
      return {
        total,
        used,
        available,
        percent: Number(((used / total) * 100).toFixed(1)),
        swapTotal,
        swapUsed,
        swapPercent: swapTotal > 0 ? Number(((swapUsed / swapTotal) * 100).toFixed(1)) : 0,
      };
    }
  } catch {
    // fallback to os module
  }
  const total = os.totalmem();
  const available = os.freemem();
  const used = Math.max(0, total - available);
  return {
    total,
    used,
    available,
    percent: total > 0 ? Number(((used / total) * 100).toFixed(1)) : 0,
    swapTotal: 0,
    swapUsed: 0,
    swapPercent: 0,
  };
}

function statfsWithTimeout(mountpoint, timeoutMs) {
  let timer;
  return Promise.race([
    fsp.statfs(mountpoint),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('STATFS_TIMEOUT')), timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
}

async function readDiskStats() {
  if (cachedDiskStats.disks.length > 0 && Date.now() - cachedDiskStats.ts < SYSTEM_DISK_CACHE_MS) {
    return cachedDiskStats.disks;
  }

  let mountEntries = [];
  try {
    const raw = await fsp.readFile('/proc/self/mounts', 'utf8');
    const byDevice = new Map();
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      const parts = line.split(' ');
      if (parts.length < 3) continue;
      const dev = unescapeMountField(parts[0]);
      const mp = unescapeMountField(parts[1]);
      const fstype = parts[2];

      if (SYSTEM_EXCLUDED_FS_RE.test(fstype)) continue;
      if (!SYSTEM_ALLOWED_FS_RE.test(fstype)) continue;
      if (/gdrive|rclone/i.test(dev) || /gdrive/i.test(mp)) continue;
      if (
        mp === '/boot' ||
        mp.startsWith('/boot/') ||
        mp.startsWith('/run/') ||
        mp.startsWith('/dev/') ||
        mp.startsWith('/proc/') ||
        mp.startsWith('/sys/') ||
        mp.startsWith('/snap/')
      ) {
        continue;
      }

      const existing = byDevice.get(dev);
      if (!existing || mp.length < existing.mp.length) {
        byDevice.set(dev, { dev, mp, fstype });
      }
    }
    mountEntries = Array.from(byDevice.values());
  } catch {
    mountEntries = [];
  }

  const results = await Promise.all(
    mountEntries.map(async ({ dev, mp, fstype }) => {
      try {
        const st = await statfsWithTimeout(mp, SYSTEM_STATFS_TIMEOUT_MS);
        const total = Number(st.bsize) * Number(st.blocks);
        if (!Number.isFinite(total) || total <= 0) return null;
        const free = Number(st.bsize) * Number(st.bfree);
        const avail = Number(st.bsize) * Number(st.bavail);
        const used = Math.max(0, total - free);
        const denom = used + avail;
        const percent = denom > 0 ? Math.min(100, (used / denom) * 100) : 0;
        return {
          mount: mp,
          device: dev,
          label: formatDiskLabel(mp),
          fs: fstype,
          total,
          used,
          avail,
          percent: Number(percent.toFixed(1)),
        };
      } catch {
        return null;
      }
    })
  );

  const disks = results.filter(Boolean).sort((a, b) => {
    if (a.mount === '/') return -1;
    if (b.mount === '/') return 1;
    if (a.mount === '/srv/oc/data') return -1;
    if (b.mount === '/srv/oc/data') return 1;
    return a.mount.localeCompare(b.mount);
  });

  cachedDiskStats = { ts: Date.now(), disks };
  return disks;
}

async function handleGetSystem(res) {
  if (cachedSystemPayload.data && Date.now() - cachedSystemPayload.ts < SYSTEM_RESPONSE_CACHE_MS) {
    return sendJson(res, 200, cachedSystemPayload.data);
  }
  const [cpuPercent, memory, disks] = await Promise.all([
    sampleCpuPercent(),
    readMemoryStats(),
    readDiskStats(),
  ]);
  const [load1, load5, load15] = os.loadavg();
  const data = {
    ts: Date.now(),
    uptimeSec: Math.floor(os.uptime()),
    cpu: {
      percent: Number(cpuPercent.toFixed(1)),
      cores: os.cpus().length || 1,
      load1: Number(load1.toFixed(2)),
      load5: Number(load5.toFixed(2)),
      load15: Number(load15.toFixed(2)),
    },
    memory,
    disks,
  };
  cachedSystemPayload = { ts: Date.now(), data };
  return sendJson(res, 200, data);
}

const galleryCache = new Map();

async function handleGetUnsplash(reqUrl, res) {
  if (!UNSPLASH_ACCESS_KEY) {
    return sendError(res, 503, 'Unsplash API key not configured');
  }
  const q = (reqUrl.searchParams.get('q') || '').trim().slice(0, 80);
  const force = reqUrl.searchParams.get('force') === '1';
  const cacheKey = `unsplash:${q}`;
  const cached = galleryCache.get(cacheKey);
  if (!force && cached && Date.now() - cached.ts < 5 * 60 * 1000) {
    return sendJson(res, 200, { source: 'unsplash', results: cached.results });
  }

  const endpoint = q
    ? `https://api.unsplash.com/search/photos?query=${encodeURIComponent(q)}&orientation=landscape&per_page=9&content_filter=high`
    : `https://api.unsplash.com/photos/random?orientation=landscape&count=9&content_filter=high`;

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    const resp = await fetch(endpoint, {
      signal: controller.signal,
      headers: {
        Authorization: `Client-ID ${UNSPLASH_ACCESS_KEY}`,
        'Accept-Version': 'v1',
        'User-Agent': 'HorizonStartpage/1.0',
      },
    });
    clearTimeout(timer);
    if (!resp.ok) {
      return sendError(res, resp.status, `Unsplash API HTTP ${resp.status}`);
    }
    const data = await resp.json();
    const list = q ? (Array.isArray(data?.results) ? data.results : []) : (Array.isArray(data) ? data : []);
    const results = list
      .filter((item) => item && item.urls)
      .map((item) => ({
        id: item.id,
        thumb: item.urls.small || item.urls.regular,
        url: item.urls.raw ? `${item.urls.raw}&auto=format&fit=crop&w=2400&q=85` : (item.urls.full || item.urls.regular),
        title: item.alt_description || item.description || (q ? `Unsplash · ${q}` : 'Unsplash 精选摄影'),
        author: item.user?.name || 'Unsplash',
      }));
    galleryCache.set(cacheKey, { ts: Date.now(), results });
    return sendJson(res, 200, { source: 'unsplash', results });
  } catch (err) {
    return sendError(res, 502, `Unsplash fetch failed: ${err.message}`);
  }
}

async function handleGetWallhaven(reqUrl, res) {
  const q = (reqUrl.searchParams.get('q') || '').trim().slice(0, 80);
  const force = reqUrl.searchParams.get('force') === '1';
  const cacheKey = `wallhaven:${q}`;
  const cached = galleryCache.get(cacheKey);
  if (!force && cached && Date.now() - cached.ts < 5 * 60 * 1000) {
    return sendJson(res, 200, { source: 'wallhaven', results: cached.results });
  }

  const params = new URLSearchParams({
    categories: '100',
    purity: '100',
    ratios: '16x9,16x10',
    atleast: '1920x1080',
    sorting: q ? 'relevance' : (force ? 'random' : 'toplist'),
    topRange: '1M',
  });
  if (q) params.set('q', q);

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    const resp = await fetch(`https://wallhaven.cc/api/v1/search?${params.toString()}`, {
      signal: controller.signal,
      headers: { 'User-Agent': 'HorizonStartpage/1.0' },
    });
    clearTimeout(timer);
    if (!resp.ok) {
      return sendError(res, resp.status, `Wallhaven API HTTP ${resp.status}`);
    }
    const data = await resp.json();
    const list = Array.isArray(data?.data) ? data.data.slice(0, 9) : [];
    const results = list
      .filter((item) => item && item.path)
      .map((item) => ({
        id: item.id,
        thumb: item.thumbs?.small || item.thumbs?.original || item.path,
        url: item.path,
        title: q ? `Wallhaven · ${q} (${item.resolution || 'HD'})` : `Wallhaven 精选 (${item.resolution || 'HD'})`,
        author: 'Wallhaven',
      }));
    galleryCache.set(cacheKey, { ts: Date.now(), results });
    return sendJson(res, 200, { source: 'wallhaven', results });
  } catch (err) {
    return sendError(res, 502, `Wallhaven fetch failed: ${err.message}`);
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const reqUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = decodeURIComponent(reqUrl.pathname);
    const isHead = req.method === 'HEAD';
    const isGetOrHead = req.method === 'GET' || isHead;

    if (isGetOrHead && (pathname === '/' || pathname === '/index.html')) {
      return await serveFileSafe(req, res, __dirname, 'index.html', 'no-cache', isHead);
    }

    if (isGetOrHead && pathname === '/sw.js') {
      return await serveFileSafe(req, res, __dirname, 'sw.js', 'no-cache', isHead, { 'Service-Worker-Allowed': '/' });
    }

    if (isGetOrHead && pathname === '/styles.css') {
      return await serveFileSafe(req, res, __dirname, 'styles.css', 'public, max-age=86400', isHead);
    }

    if (isGetOrHead && (pathname === '/favicon.ico' || pathname === '/favicon.png' || pathname === '/apple-touch-icon.png')) {
      return await serveFileSafe(req, res, __dirname, pathname.slice(1), 'public, max-age=2592000, immutable', isHead);
    }

    if (isGetOrHead && pathname === '/healthz') {
      if (isHead) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end();
      }
      return sendJson(res, 200, { ok: true });
    }

    if (isGetOrHead && pathname.startsWith('/wallpapers/')) {
      const rel = pathname.slice('/wallpapers/'.length);
      return await serveFileSafe(req, res, WALLPAPERS_DIR, rel, 'public, max-age=2592000, immutable', isHead);
    }

    if (isGetOrHead && pathname.startsWith('/data/wallpapers/')) {
      const rel = pathname.slice('/data/wallpapers/'.length);
      return await serveFileSafe(req, res, DATA_WALLPAPERS_DIR, rel, 'public, max-age=2592000, immutable', isHead);
    }

    if (req.method === 'GET' && pathname === '/api/state') {
      try {
        const raw = await fsp.readFile(STATE_FILE, 'utf8');
        return sendJson(res, 200, { exists: true, state: JSON.parse(raw) });
      } catch {
        return sendJson(res, 200, { exists: false, state: null });
      }
    }

    if (req.method === 'PUT' && pathname === '/api/state') {
      if (!isAuthorizedWrite(req)) return sendError(res, 401, 'Unauthorized');
      const raw = await readBody(req, 2 * 1024 * 1024);
      const parsed = JSON.parse(raw.toString('utf8'));
      const sanitized = sanitizeState(parsed);
      if (!sanitized) return sendError(res, 400, 'Invalid state payload');
      const tmpFile = `${STATE_FILE}.tmp.${Date.now()}`;
      await fsp.writeFile(tmpFile, JSON.stringify(sanitized, null, 2), 'utf8');
      await fsp.rename(tmpFile, STATE_FILE);
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && pathname === '/api/wallpaper') {
      if (!isAuthorizedWrite(req)) return sendError(res, 401, 'Unauthorized');
      const raw = await readBody(req, 25 * 1024 * 1024);
      const body = JSON.parse(raw.toString('utf8'));
      const dataUrl = typeof body?.dataUrl === 'string' ? body.dataUrl : '';
      const match = /^data:(image\/(?:png|jpeg|jpg|webp|gif)|video\/(?:mp4|webm));base64,([A-Za-z0-9+/=]+)$/i.exec(dataUrl);
      if (!match) return sendError(res, 400, 'Unsupported file format');

      const mime = match[1].toLowerCase();
      const extMap = {
        'image/png': '.png',
        'image/jpeg': '.jpg',
        'image/jpg': '.jpg',
        'image/webp': '.webp',
        'image/gif': '.gif',
        'video/mp4': '.mp4',
        'video/webm': '.webm',
      };
      const ext = extMap[mime] || '.bin';
      const filename = `custom-${Date.now()}${ext}`;
      const targetPath = path.join(DATA_WALLPAPERS_DIR, filename);
      await fsp.writeFile(targetPath, Buffer.from(match[2], 'base64'));

      // Keep only the 3 most recent custom uploaded wallpapers
      try {
        const files = (await fsp.readdir(DATA_WALLPAPERS_DIR))
          .filter((f) => f.startsWith('custom-'))
          .sort();
        while (files.length > 3) {
          const old = files.shift();
          if (old) await fsp.unlink(path.join(DATA_WALLPAPERS_DIR, old)).catch(() => {});
        }
      } catch {
        // ignore cleanup error
      }

      return sendJson(res, 200, { url: `/data/wallpapers/${filename}` });
    }

    if (req.method === 'GET' && pathname === '/api/system') {
      return await handleGetSystem(res);
    }

    if (req.method === 'GET' && pathname === '/api/bing') {
      return await handleGetBing(reqUrl, res);
    }

    if (req.method === 'GET' && pathname === '/api/bing-image') {
      const file = reqUrl.searchParams.get('file') || '';
      if (!/^[A-Za-z0-9_.-]+\.jpg$/.test(file)) {
        res.writeHead(400);
        return res.end('Invalid filename');
      }
      return await serveFileSafe(req, res, CACHE_BING_DIR, file, 'public, max-age=2592000, immutable', isHead);
    }

    if (req.method === 'GET' && pathname === '/api/favicon') {
      return await handleGetFavicon(reqUrl, res);
    }

    if (req.method === 'GET' && pathname === '/api/unsplash') {
      return await handleGetUnsplash(reqUrl, res);
    }

    if (req.method === 'GET' && pathname === '/api/wallhaven') {
      return await handleGetWallhaven(reqUrl, res);
    }

    res.writeHead(404);
    res.end('Not Found');
  } catch (err) {
    if (err.message === 'PAYLOAD_TOO_LARGE') {
      return sendError(res, 413, 'Payload too large');
    }
    return sendError(res, 500, 'Internal Server Error');
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Homepage server listening on http://${HOST}:${PORT}`);
});
