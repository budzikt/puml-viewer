'use strict';

const http        = require('http');
const { spawnSync } = require('child_process');
const fs          = require('fs');
const path        = require('path');

const DIAGRAMS_DIR = process.env.DIAGRAMS_DIR || '/diagrams';
const PLANTUML_JAR = '/opt/plantuml.jar';
const PORT         = parseInt(process.env.PORT || '8080', 10);

// ---------------------------------------------------------------------------
// File helpers
// ---------------------------------------------------------------------------

// Live scan of the diagrams directory for *.puml files (sorted).
function listPumlFiles() {
  try {
    return fs.readdirSync(DIAGRAMS_DIR)
      .filter((name) => name.toLowerCase().endsWith('.puml'))
      .sort();
  } catch (err) {
    return [];
  }
}

// Resolve a requested filename to a safe absolute path inside DIAGRAMS_DIR.
// Returns null if the name escapes the directory or isn't a .puml file.
function resolvePumlPath(name) {
  if (!name || !name.toLowerCase().endsWith('.puml')) {
    return null;
  }
  // Strip any directory components - only allow flat filenames.
  const base = path.basename(name);
  const full = path.join(DIAGRAMS_DIR, base);
  if (path.dirname(full) !== path.resolve(DIAGRAMS_DIR)) {
    return null;
  }
  return full;
}

// ---------------------------------------------------------------------------
// Render helpers
// ---------------------------------------------------------------------------

// Cache the last render per file, keyed by the file's mtime. We only re-spawn
// java when the file actually changed - most polls hit an unchanged file and
// return the cached result, so the JVM cold-start happens only on real edits.
// Errors are cached too: a broken file's mtime won't change until it's edited,
// so there's no point re-rendering it on every poll.
const renderCache = new Map(); // pumlPath -> { mtimeMs, result }

function renderSvg(pumlPath) {
  if (!pumlPath || !fs.existsSync(pumlPath)) {
    return { error: `File not found: ${pumlPath || '(none)'}` };
  }

  const mtimeMs = fs.statSync(pumlPath).mtimeMs;
  const cached  = renderCache.get(pumlPath);
  if (cached && cached.mtimeMs === mtimeMs) {
    return cached.result;
  }

  const input  = fs.readFileSync(pumlPath);
  const result = spawnSync(
    'java',
    ['-jar', PLANTUML_JAR, '-tsvg', '-pipe'],
    { input, timeout: 20_000, maxBuffer: 10 * 1024 * 1024 }
  );

  
  let rendered;
  if (result.status === 0 && result.stdout && result.stdout.length > 0) {
    rendered = { svg: result.stdout };
  } else {
    const msg = result.stderr
      ? result.stderr.toString('utf8').slice(0, 200)
      : 'plantuml returned no output';
    rendered = { error: msg };
  }

  renderCache.set(pumlPath, { mtimeMs, result: rendered });
  return rendered;
}

function svgError(msg) {
  const safe = msg
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .slice(0, 120);
  return Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="80">' +
    '<rect width="640" height="80" fill="#fff0f0"/>' +
    '<text x="12" y="24" font-family="monospace" font-size="13" fill="#c53030">Render error</text>' +
    `<text x="12" y="50" font-family="monospace" font-size="11" fill="#742a2a">${safe}</text>` +
    '</svg>'
  );
}

function escapeHtml(s) {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ---------------------------------------------------------------------------
// HTML pages
// ---------------------------------------------------------------------------

// Index: a link aggregator over every .puml file in the folder (scanned live).
function indexHtml() {
  const files = listPumlFiles();
  const items = files.length
    ? files.map((f) =>
        `<li><a href="/view?file=${encodeURIComponent(f)}">${escapeHtml(f)}</a></li>`
      ).join('\n')
    : '<li class="empty">No .puml files found in this folder.</li>';

  return Buffer.from(`<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <title>PlantUML diagrams</title>
  <style>
    body { font-family: sans-serif; margin: 2rem; }
    h1 { font-size: 1.3rem; }
    ul { line-height: 1.8; }
    .empty { color: #888; list-style: none; }
    .hint { color: #888; font-size: 0.85rem; }
  </style>
</head>
<body>
  <h1>PlantUML diagrams</h1>
  <ul>
${items}
  </ul>
  <p class="hint">Folder is scanned live - add a .puml file and reload this page.</p>
</body>
</html>`, 'utf8');
}

// Per-file viewer: live-polls /diagram.svg for the selected file.
function viewHtml(file) {
  const safeFile = escapeHtml(file);
  const qs       = encodeURIComponent(file);
  return Buffer.from(`<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <title>${safeFile}</title>
  <style>
    body { font-family: sans-serif; margin: 1rem; }
    #status { font-size: 0.85rem; margin-top: 0.5rem; }
    #status.ok { color: #2f855a; }
    #status.err { color: #c53030; }
    a { font-size: 0.9rem; }
  </style>
</head>
<body>
  <p><a href="/">&larr; all diagrams</a> &nbsp;|&nbsp; <strong>${safeFile}</strong></p>
  <div id="frame">
    <img id="diagram" src="/diagram.svg?file=${qs}" alt="diagram" />
  </div>
  <div id="status" class="ok">polling every 2s</div>
  <script>
    const FILE   = ${JSON.stringify(file)};
    const img    = document.getElementById('diagram');
    const status = document.getElementById('status');
    let errors = 0;

    function refresh() {
      const next = new Image();
      next.onload = () => {
        img.src            = next.src;
        errors             = 0;
        status.className   = 'ok';
        status.textContent = 'last render: ' + new Date().toLocaleTimeString();
      };
      next.onerror = () => {
        errors++;
        status.className   = 'err';
        status.textContent = 'render error (attempt ' + errors + ')';
      };
      next.src = '/diagram.svg?file=' + encodeURIComponent(FILE) + '&t=' + Date.now();
    }

    setInterval(refresh, 2000);
  </script>
</body>
</html>`, 'utf8');
}

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------
const server = http.createServer((req, res) => {
  const parsed = new URL(req.url || '/', 'http://localhost');
  const pathname = parsed.pathname;

  if (pathname === '/' || pathname === '/index.html') {
    const body = indexHtml();
    res.writeHead(200, {
      'Content-Type':   'text/html; charset=utf-8',
      'Content-Length': body.length,
      'Cache-Control':  'no-store',
    });
    res.end(body);
    return;
  }

  if (pathname === '/view') {
    const file = parsed.searchParams.get('file') || '';
    if (!resolvePumlPath(file)) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Unknown or invalid diagram');
      return;
    }
    const body = viewHtml(path.basename(file));
    res.writeHead(200, {
      'Content-Type':   'text/html; charset=utf-8',
      'Content-Length': body.length,
      'Cache-Control':  'no-store',
    });
    res.end(body);
    return;
  }

  if (pathname === '/diagram.svg') {
    const file     = parsed.searchParams.get('file') || '';
    const pumlPath = resolvePumlPath(file);
    const { svg, error } = pumlPath
      ? renderSvg(pumlPath)
      : { error: `Invalid file: ${file}` };
    const body = error ? svgError(error) : svg;
    res.writeHead(200, {
      'Content-Type':   'image/svg+xml',
      'Content-Length': body.length,
      'Cache-Control':  'no-store',
    });
    res.end(body);
    return;
  }

  res.writeHead(404);
  res.end('Not found');
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`  PlantUML live viewer  ->  http://localhost:${PORT}`);
  console.log(`  Watching folder       ->  ${DIAGRAMS_DIR}`);
  console.log(`  Refresh interval      ->  2s (browser-side polling)`);
});
