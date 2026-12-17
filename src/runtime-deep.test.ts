import { describe, test, expect, afterAll } from 'bun:test';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import {
  hash,
  hashString,
  hashToHex,
  hashFile,
  hashFileSync,
  contentHash,
  ContentHasher,
  createETag,
  createFileETag,
  compareETag,
  hashingHelpers,
  type HashAlgorithm,
} from './hashing/hash-utils';
import {
  compressGzip,
  decompressGzip,
  compressDeflate,
  decompressDeflate,
  compressGzipAsync,
  decompressGzipAsync,
  MessageCompressor,
  PerMessageDeflate,
  createBunWebSocketOptions,
} from './websocket/compression';
import {
  BunFileServer,
  serveStatic,
  sendFile,
} from './static/file-server';
import {
  StreamingResponse,
  SSEStream,
  streamBody,
  collectStream,
  pipeStream,
  transformStream,
  createLineStream,
  createJSONStream,
} from './streaming/stream-utils';
import { BunWorkerPool, InlineWorkerPool, createWorkerScript } from './worker/worker-pool';

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup failures
    }
  }
});

describe('hash utils — all algorithms', () => {
  test('hash supports every documented algorithm with string input', () => {
    const algorithms: HashAlgorithm[] = [
      'wyhash',
      'adler32',
      'crc32',
      'cityHash32',
      'cityHash64',
      'murmur32v3',
      'murmur32v2',
      'murmur64v2',
    ];
    for (const algorithm of algorithms) {
      const result = hash('orbit', algorithm);
      expect(['number', 'bigint']).toContain(typeof result);
    }
  });

  test('64-bit algorithms return bigint and differ with seed', () => {
    const a = hash('seed-me', 'cityHash64', 1);
    const b = hash('seed-me', 'cityHash64', 2);
    expect(typeof a).toBe('bigint');
    expect(a).not.toBe(b);
  });

  test('murmur32 variants honor the seed', () => {
    expect(typeof hash('x', 'murmur32v3', 7)).toBe('number');
    expect(hash('x', 'murmur32v3', 7)).not.toBe(hash('x', 'murmur32v3', 8));
    expect(hash('x', 'murmur32v2', 7)).not.toBe(hash('x', 'murmur32v2', 8));
  });

  test('unknown algorithm falls back to wyhash', () => {
    expect(hash('fallback', 'nope' as HashAlgorithm)).toBe(hash('fallback', 'wyhash'));
  });

  test('Uint8Array and ArrayBuffer inputs hash identically for the same bytes', () => {
    const bytes = new TextEncoder().encode('byte-array-input');
    const fromBytes = hashToHex(bytes);
    const fromBuffer = hashToHex(new Uint8Array(bytes.buffer as ArrayBuffer));
    expect(fromBytes).toBe(fromBuffer);
    expect(hash(bytes.buffer as ArrayBuffer)).toBe(hash(bytes));
  });

  test('hashToHex pads 32-bit and 64-bit output to fixed width', () => {
    const short = hashToHex('x', 'crc32');
    expect(short).toMatch(/^[0-9a-f]{8}$/);
    const long = hashToHex('x', 'cityHash64');
    expect(long).toMatch(/^[0-9a-f]{16}$/);
  });

  test('hashString and hashToHex agree for the same algorithm', () => {
    expect(hashString('same', 'wyhash')).toBe(hashToHex('same', 'wyhash'));
  });

  test('hashFile hashes file contents and matches in-memory hashing', async () => {
    const dir = makeTempDir('orbit-hash-');
    const file = join(dir, 'data.txt');
    writeFileSync(file, 'file-content');
    const fileHash = await hashFile(file);
    expect(fileHash).toMatch(/^[0-9a-f]+$/);
    expect(fileHash).toBe(hashToHex(new TextEncoder().encode('file-content')));
  });

  test('hashFile rejects when file does not exist', async () => {
    const missing = join(tmpdir(), 'orbit-does-not-exist-' + Date.now() + '.txt');
    await expect(hashFile(missing)).rejects.toThrow();
  });

  test('hashFileSync is explicitly unsupported', () => {
    expect(() => hashFileSync('/tmp/any')).toThrow(/not supported/i);
  });

  test('contentHash applies prefix and length truncation', () => {
    const full = contentHash('hello', { algorithm: 'wyhash' });
    expect(contentHash('hello', { prefix: 'v1-', length: 4 })).toBe('v1-' + full.slice(0, 4));
    expect(contentHash('hello', { length: 0 })).toBe(full);
  });

  test('ContentHasher caches string and Uint8Array hashes and clears', () => {
    const hasher = new ContentHasher({ length: 10, prefix: 'h-' });
    const first = hasher.hash('cached');
    expect(first.startsWith('h-')).toBe(true);
    expect(first).toHaveLength(12);
    const original = contentHash;
    expect(hasher.hash('cached')).toBe(first);

    const bytes = new TextEncoder().encode('cached');
    expect(hasher.hash(bytes)).toBe(first);

    hasher.clear();
    expect(hasher.hash('cached')).toBe(first);
  });

  test('ContentHasher.hashFile caches by path and applies prefix/length', async () => {
    const dir = makeTempDir('orbit-hasher-');
    const file = join(dir, 'f.txt');
    writeFileSync(file, 'hasher-file');
    const hasher = new ContentHasher({ algorithm: 'crc32', length: 6, prefix: 'p:' });
    const first = await hasher.hashFile(file);
    expect(first).toMatch(/^p:[0-9a-f]{6}$/);
    expect(await hasher.hashFile(file)).toBe(first);
  });

  test('createFileETag supports Date and number mtimes, weak and strong', () => {
    const date = new Date(1700000000000);
    expect(createFileETag(100, date)).toBe(createFileETag(100, date.getTime()));
    expect(createFileETag(100, date, true)).toMatch(/^W\/"/);
    expect(createFileETag(100, date, false)).toMatch(/^"[0-9a-f]+"$/);
    expect(compareETag(createFileETag(100, date), createFileETag(100, date, false))).toBe(true);
    expect(compareETag('"abc"', 'W/"abc"')).toBe(true);
    expect(compareETag('"abc"', '"abd"')).toBe(false);
  });

  test('createETag strong/weak compare equal after normalization', () => {
    expect(compareETag(createETag('x', true), createETag('x', false))).toBe(true);
  });

  test('hashingHelpers exposes the full helper surface', () => {
    expect(hashingHelpers.hash).toBe(hash);
    expect(hashingHelpers.hashString).toBe(hashString);
    expect(hashingHelpers.hashToHex).toBe(hashToHex);
    expect(hashingHelpers.hashFile).toBe(hashFile);
    expect(hashingHelpers.contentHash).toBe(contentHash);
    expect(hashingHelpers.createETag).toBe(createETag);
    expect(hashingHelpers.createFileETag).toBe(createFileETag);
    expect(hashingHelpers.compareETag).toBe(compareETag);
  });
});

describe('websocket compression — edge cases', () => {
  test('gzip and deflate support string, Uint8Array, level, and async variants', async () => {
    const text = 'hello world '.repeat(50);
    const gz = compressGzip(text, 9);
    expect(new TextDecoder().decode(decompressGzip(gz))).toBe(text);

    const bytes = new TextEncoder().encode(text);
    expect(new TextDecoder().decode(decompressGzip(compressGzip(bytes)))).toBe(text);
    expect(new TextDecoder().decode(decompressDeflate(compressDeflate(bytes, 1)))).toBe(text);

    const asyncGz = await compressGzipAsync(text);
    expect(new TextDecoder().decode(await decompressGzipAsync(asyncGz))).toBe(text);
    const asyncBytes = await compressGzipAsync(bytes);
    expect(new TextDecoder().decode(await decompressGzipAsync(asyncBytes))).toBe(text);
  });

  test('MessageCompressor leaves small or incompressible payloads untouched', () => {
    const compressor = new MessageCompressor({ threshold: 10 });
    const small = compressor.compress('tiny');
    expect(small.compressed).toBe(false);
    expect(new TextDecoder().decode(small.data)).toBe('tiny');
    expect(compressor.decompress(small.data, false)).toBe(small.data);

    // Incompressible random bytes above threshold: deflate expands them
    const random = new Uint8Array(256);
    for (let i = 0; i < random.length; i++) random[i] = (i * 73 + 19) % 256;
    const large = compressor.compress(random);
    if (!large.compressed) {
      expect(large.data).toBe(random);
    } else {
      expect(large.data.length).toBeLessThan(random.length);
    }
  });

  test('MessageCompressor round-trips compressible payloads', () => {
    const compressor = new MessageCompressor({ threshold: 64, level: 9 });
    const text = 'compressible payload '.repeat(40);
    const result = compressor.compress(text);
    expect(result.compressed).toBe(true);
    expect(result.data.length).toBeLessThan(new TextEncoder().encode(text).length);
    expect(new TextDecoder().decode(compressor.decompress(result.data, true))).toBe(text);
  });

  test('PerMessageDeflate builds extension headers and round-trips messages', () => {
    const defaults = new PerMessageDeflate();
    expect(defaults.getExtensionHeader()).toBe(
      'permessage-deflate; server_no_context_takeover; client_no_context_takeover'
    );

    const custom = new PerMessageDeflate({
      serverNoContextTakeover: false,
      clientNoContextTakeover: false,
      serverMaxWindowBits: 10,
      clientMaxWindowBits: 12,
      threshold: 16,
    });
    expect(custom.getExtensionHeader()).toBe(
      'permessage-deflate; server_max_window_bits=10; client_max_window_bits=12'
    );

    const payload = 'permessage-deflate '.repeat(30);
    const compressed = custom.compressMessage(payload);
    expect(compressed.rsv1).toBe(true);
    expect(new TextDecoder().decode(custom.decompressMessage(compressed.data, compressed.rsv1))).toBe(payload);

    const tiny = custom.compressMessage('hi');
    expect(tiny.rsv1).toBe(false);
    expect(custom.decompressMessage(tiny.data, tiny.rsv1)).toBe(tiny.data);
  });

  test('createBunWebSocketOptions only enables perMessageDeflate when requested', () => {
    expect(createBunWebSocketOptions()).toEqual({});
    expect(createBunWebSocketOptions({ enabled: false })).toEqual({});
    expect(createBunWebSocketOptions({ enabled: true })).toEqual({ perMessageDeflate: true });
  });
});

describe('BunFileServer', () => {
  function createSite() {
    const root = makeTempDir('orbit-static-');
    writeFileSync(join(root, 'index.html'), '<h1>home</h1>');
    writeFileSync(join(root, 'app.js'), 'console.log(1)');
    writeFileSync(join(root, 'data.bin'), new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]));
    writeFileSync(join(root, '.env'), 'SECRET=1');
    mkdirSync(join(root, 'sub'));
    writeFileSync(join(root, 'sub', 'index.html'), '<h1>sub</h1>');
    mkdirSync(join(root, 'assets'));
    writeFileSync(join(root, 'assets', 'logo.png'), new Uint8Array([137, 80, 78, 71]));
    return root;
  }

  test('serves index.html at the root with content type and etag', async () => {
    const root = createSite();
    const server = new BunFileServer({ root });
    const res = await server.serve(new Request('http://localhost/'));
    expect(res).not.toBeNull();
    expect(res!.status).toBe(200);
    expect(res!.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
    expect(await res!.text()).toBe('<h1>home</h1>');
    expect(res!.headers.get('ETag')).toMatch(/^"[0-9a-f]+"$/);
    expect(res!.headers.get('Last-Modified')).toBeTruthy();
  });

  test('serves nested index and static files', async () => {
    const root = createSite();
    const server = new BunFileServer({ root });
    const sub = await server.serve(new Request('http://localhost/sub'));
    expect(await sub!.text()).toBe('<h1>sub</h1>');

    const js = await server.serve(new Request('http://localhost/app.js'));
    expect(js!.headers.get('Content-Type')).toBe('application/javascript; charset=utf-8');
    expect(await js!.text()).toBe('console.log(1)');

    const png = await server.serve(new Request('http://localhost/assets/logo.png'));
    expect(png!.headers.get('Content-Type')).toBe('image/png');

    const unknown = await server.serve(new Request('http://localhost/data.bin'));
    expect(unknown!.headers.get('Content-Type')).toBe('application/octet-stream');
  });

  test('index can be configured as a string or array', async () => {
    const root = createSite();
    const single = new BunFileServer({ root, index: 'app.js' });
    const res = await single.serve(new Request('http://localhost/'));
    expect(await res!.text()).toBe('console.log(1)');

    const multiple = new BunFileServer({ root, index: ['missing.html', 'index.html'] });
    const res2 = await multiple.serve(new Request('http://localhost/'));
    expect(await res2!.text()).toBe('<h1>home</h1>');
  });

  test('blocks path traversal attempts with 403', async () => {
    const root = createSite();
    const server = new BunFileServer({ root });
    const res = await server.serve(new Request('http://localhost/%2e%2e%2f%2e%2e%2fetc%2fpasswd'));
    expect(res!.status).toBe(403);
    expect(await res!.text()).toBe('Forbidden');
  });

  test('dotfiles obey allow / deny / ignore modes', async () => {
    const root = createSite();

    const deny = new BunFileServer({ root, dotfiles: 'deny' });
    const denied = await deny.serve(new Request('http://localhost/.env'));
    expect(denied!.status).toBe(403);

    const ignore = new BunFileServer({ root, dotfiles: 'ignore' });
    const ignored = await ignore.serve(new Request('http://localhost/.env'));
    expect(ignored).toBeNull();

    const allow = new BunFileServer({ root, dotfiles: 'allow' });
    const allowed = await allow.serve(new Request('http://localhost/.env'));
    expect(allowed!.status).toBe(200);
    expect(await allowed!.text()).toBe('SECRET=1');

    // default mode is ignore
    const defaults = new BunFileServer({ root });
    expect(await defaults.serve(new Request('http://localhost/.env'))).toBeNull();
  });

  test('returns null for missing files and can serve a fallback', async () => {
    const root = createSite();
    writeFileSync(join(root, '404.html'), 'not found page');
    const noFallback = new BunFileServer({ root });
    expect(await noFallback.serve(new Request('http://localhost/missing.txt'))).toBeNull();

    const withFallback = new BunFileServer({ root, fallback: '404.html' });
    const res = await withFallback.serve(new Request('http://localhost/missing.txt'));
    expect(res).not.toBeNull();
    expect(await res!.text()).toBe('not found page');
  });

  test('serves directories only through index resolution', async () => {
    const root = createSite();
    mkdirSync(join(root, 'empty-dir'));
    const server = new BunFileServer({ root });
    expect(await server.serve(new Request('http://localhost/empty-dir'))).toBeNull();
  });

  test('custom headers, maxAge, immutable, and disabled validators', async () => {
    const root = createSite();
    const server = new BunFileServer({
      root,
      headers: { 'X-Custom': 'yes' },
      maxAge: 3600,
      immutable: true,
      etag: false,
      lastModified: false,
    });
    const res = await server.serve(new Request('http://localhost/app.js'));
    expect(res!.headers.get('X-Custom')).toBe('yes');
    expect(res!.headers.get('Cache-Control')).toBe('max-age=3600, immutable');
    expect(res!.headers.get('ETag')).toBeNull();
    expect(res!.headers.get('Last-Modified')).toBeNull();

    const noImmutable = new BunFileServer({ root, maxAge: 60 });
    const res2 = await noImmutable.serve(new Request('http://localhost/app.js'));
    expect(res2!.headers.get('Cache-Control')).toBe('max-age=60');

    const noMaxAge = new BunFileServer({ root });
    const res3 = await noMaxAge.serve(new Request('http://localhost/app.js'));
    expect(res3!.headers.get('Cache-Control')).toBeNull();
  });

  test('conditional requests return 304 via ETag and If-Modified-Since', async () => {
    const root = createSite();
    const server = new BunFileServer({ root });
    const first = await server.serve(new Request('http://localhost/app.js'));
    const etag = first!.headers.get('ETag')!;
    const lastModified = first!.headers.get('Last-Modified')!;

    const cached = await server.serve(
      new Request('http://localhost/app.js', { headers: { 'If-None-Match': etag } })
    );
    expect(cached!.status).toBe(304);

    const stale = await server.serve(
      new Request('http://localhost/app.js', { headers: { 'If-None-Match': '"other"' } })
    );
    expect(stale!.status).toBe(200);

    const future = new Date(Date.now() + 60_000).toUTCString();
    const notModified = await server.serve(
      new Request('http://localhost/app.js', { headers: { 'If-Modified-Since': future } })
    );
    expect(notModified!.status).toBe(304);

    const past = new Date(Date.now() - 60_000).toUTCString();
    const modified = await server.serve(
      new Request('http://localhost/app.js', { headers: { 'If-Modified-Since': past } })
    );
    expect(modified!.status).toBe(200);
  });

  test('range requests return 206 with the correct slice and 416 for invalid ranges', async () => {
    const root = createSite();
    const server = new BunFileServer({ root });

    const partial = await server.serve(
      new Request('http://localhost/data.bin', { headers: { Range: 'bytes=2-5' } })
    );
    expect(partial!.status).toBe(206);
    expect(partial!.headers.get('Content-Range')).toBe('bytes 2-5/10');
    expect(partial!.headers.get('Content-Length')).toBe('4');
    expect(partial!.headers.get('Accept-Ranges')).toBe('bytes');
    expect(new Uint8Array(await partial!.arrayBuffer())).toEqual(new Uint8Array([2, 3, 4, 5]));

    const openEnded = await server.serve(
      new Request('http://localhost/data.bin', { headers: { Range: 'bytes=7-' } })
    );
    expect(openEnded!.status).toBe(206);
    expect(openEnded!.headers.get('Content-Range')).toBe('bytes 7-9/10');

    const suffix = await server.serve(
      new Request('http://localhost/data.bin', { headers: { Range: 'bytes=-3' } })
    );
    expect(suffix!.status).toBe(206);
    expect(suffix!.headers.get('Content-Range')).toBe('bytes 7-9/10');
    expect(new Uint8Array(await suffix!.arrayBuffer())).toEqual(new Uint8Array([7, 8, 9]));

    const suffixLargerThanFile = await server.serve(
      new Request('http://localhost/data.bin', { headers: { Range: 'bytes=-50' } })
    );
    expect(suffixLargerThanFile!.status).toBe(206);
    expect(suffixLargerThanFile!.headers.get('Content-Range')).toBe('bytes 0-9/10');

    const invalidFormat = await server.serve(
      new Request('http://localhost/data.bin', { headers: { Range: 'items=0-1' } })
    );
    expect(invalidFormat!.status).toBe(416);
    expect(await invalidFormat!.text()).toBe('Invalid Range');

    const emptyRange = await server.serve(
      new Request('http://localhost/data.bin', { headers: { Range: 'bytes=-' } })
    );
    expect(emptyRange!.status).toBe(416);
    expect(await emptyRange!.text()).toBe('Invalid Range');

    const endBeyondSize = await server.serve(
      new Request('http://localhost/data.bin', { headers: { Range: 'bytes=2-100' } })
    );
    expect(endBeyondSize!.status).toBe(206);
    expect(endBeyondSize!.headers.get('Content-Range')).toBe('bytes 2-9/10');

    const outOfBounds = await server.serve(
      new Request('http://localhost/data.bin', { headers: { Range: 'bytes=20-30' } })
    );
    expect(outOfBounds!.status).toBe(416);
    expect(outOfBounds!.headers.get('Content-Range')).toBe('bytes */10');
    expect(await outOfBounds!.text()).toBe('Range Not Satisfiable');

    const reversed = await server.serve(
      new Request('http://localhost/data.bin', { headers: { Range: 'bytes=5-2' } })
    );
    expect(reversed!.status).toBe(416);
  });

  test('serveStatic factory delegates to a reusable server', async () => {
    const root = createSite();
    const handler = serveStatic({ root });
    const res = await handler(new Request('http://localhost/app.js'));
    expect(await res!.text()).toBe('console.log(1)');
  });
});

describe('sendFile', () => {
  test('returns 404 for missing files', async () => {
    const res = await sendFile(join(tmpdir(), 'orbit-missing-' + Date.now()));
    expect(res.status).toBe(404);
    expect(await res.text()).toBe('Not Found');
  });

  test('serves files with inferred and explicit content types', async () => {
    const dir = makeTempDir('orbit-send-');
    const file = join(dir, 'report.txt');
    writeFileSync(file, 'report body');

    const res = await sendFile(file);
    expect(res.headers.get('Content-Type')).toBe('text/plain; charset=utf-8');
    expect(res.headers.get('Content-Length')).toBe('11');
    expect(await res.text()).toBe('report body');

    const csv = join(dir, 'csv.csv');
    writeFileSync(csv, 'a,b');
    const custom = await sendFile(csv, { contentType: 'text/csv', headers: { 'X-A': '1' } });
    expect(custom.headers.get('Content-Type')).toBe('text/csv');
    expect(custom.headers.get('X-A')).toBe('1');
  });

  test('download option sets Content-Disposition using default or custom name', async () => {
    const dir = makeTempDir('orbit-download-');
    const file = join(dir, 'archive.zip');
    writeFileSync(file, 'zip-data');

    const defaultName = await sendFile(file, { download: true });
    expect(defaultName.headers.get('Content-Disposition')).toBe('attachment; filename="archive.zip"');

    const customName = await sendFile(file, { download: 'renamed.zip' });
    expect(customName.headers.get('Content-Disposition')).toBe('attachment; filename="renamed.zip"');
  });
});

describe('streaming utilities', () => {
  test('StreamingResponse writes, writes lines, JSON, ends, and produces a Response', async () => {
    const stream = new StreamingResponse();
    const response = stream.toResponse();
    expect(response.headers.get('Content-Type')).toBe('text/plain; charset=utf-8');
    expect(response.headers.get('Transfer-Encoding')).toBe('chunked');

    stream.write('hello ');
    stream.writeLine('world');
    stream.writeJSON({ ok: true });
    stream.end();

    const text = await response.text();
    expect(text).toBe('hello world\n{"ok":true}');
  });

  test('StreamingResponse supports custom response headers and Uint8Array chunks', async () => {
    const stream = new StreamingResponse();
    const response = stream.toResponse({ status: 201, headers: { 'X-Stream': '1' } });
    expect(response.status).toBe(201);
    expect(response.headers.get('X-Stream')).toBe('1');
    stream.write(new TextEncoder().encode('bytes'));
    stream.end();
    expect(await response.text()).toBe('bytes');
  });

  test('StreamingResponse.end and error are idempotent and writing after end throws', async () => {
    const stream = new StreamingResponse();
    stream.end();
    stream.end();
    expect(() => stream.write('after end')).toThrow(/not initialized/i);

    const failing = new StreamingResponse();
    failing.error(new Error('stream failed'));
    await expect(failing.toResponse().text()).rejects.toThrow('stream failed');
    failing.error(new Error('second error'));
  });

  test('SSEStream emits events with ids, raw data, comments, and keepalives', async () => {
    const sse = new SSEStream();
    const response = sse.toResponse();
    expect(response.headers.get('Content-Type')).toBe('text/event-stream');
    expect(response.headers.get('Cache-Control')).toBe('no-cache');
    expect(response.headers.get('Connection')).toBe('keep-alive');

    sse.sendEvent('message', { n: 1 });
    sse.sendEvent('custom', 'plain', 'evt-7');
    sse.sendData('raw');
    sse.sendData({ raw: true });
    sse.sendComment('note');
    sse.keepAlive();
    sse.end();

    const text = await response.text();
    expect(text).toContain('id: 1\nevent: message\ndata: {"n":1}\n\n');
    expect(text).toContain('id: evt-7\nevent: custom\ndata: plain\n\n');
    expect(text).toContain('data: raw\n\n');
    expect(text).toContain('data: {"raw":true}\n\n');
    expect(text).toContain(': note\n\n');
    expect(text).toContain(': keepalive\n\n');
  });

  test('streamBody yields request body chunks and handles empty bodies', async () => {
    const request = new Request('http://localhost', { method: 'POST', body: 'chunked-body' });
    const chunks: Uint8Array[] = [];
    for await (const chunk of streamBody(request)) {
      chunks.push(chunk);
    }
    const combined = new TextDecoder().decode(await collectStream(
      new ReadableStream({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(chunk);
          controller.close();
        },
      })
    ));
    expect(combined).toBe('chunked-body');

    const empty = new Request('http://localhost', { method: 'POST' });
    const none: Uint8Array[] = [];
    for await (const chunk of streamBody(empty)) none.push(chunk);
    expect(none).toHaveLength(0);
  });

  test('collectStream concatenates multiple chunks', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('ab'));
        controller.enqueue(new TextEncoder().encode('cd'));
        controller.enqueue(new TextEncoder().encode('ef'));
        controller.close();
      },
    });
    const collected = await collectStream(stream);
    expect(new TextDecoder().decode(collected)).toBe('abcdef');
  });

  test('pipeStream forwards chunks to a writable and transformStream maps values', async () => {
    const received: Uint8Array[] = [];
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('a'));
        controller.enqueue(new TextEncoder().encode('b'));
        controller.close();
      },
    });
    const destination = new WritableStream<Uint8Array>({
      write(chunk) {
        received.push(chunk);
      },
    });
    await pipeStream(source, destination);
    expect(received.map(c => new TextDecoder().decode(c))).toEqual(['a', 'b']);

    const numbers = new ReadableStream<number>({
      start(controller) {
        controller.enqueue(1);
        controller.enqueue(2);
        controller.close();
      },
    });
    const mapped = transformStream(numbers, async (n) => n * 10);
    const reader = mapped.getReader();
    const out: number[] = [];
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      out.push(value);
    }
    expect(out).toEqual([10, 20]);
  });

  test('createLineStream handles chunk boundaries and trailing lines', async () => {
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        const encoder = new TextEncoder();
        controller.enqueue(encoder.encode('first\nsec'));
        controller.enqueue(encoder.encode('ond\nthird\npartial'));
        controller.close();
      },
    });
    const lines: string[] = [];
    for await (const line of createLineStream(source)) {
      lines.push(line);
    }
    expect(lines).toEqual(['first', 'second', 'third', 'partial']);
  });

  test('createJSONStream parses valid lines and skips blank or malformed lines', async () => {
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"a":1}\nnot json\n\n{"b":2}\n'));
        controller.close();
      },
    });
    const items: any[] = [];
    for await (const item of createJSONStream(source)) {
      items.push(item);
    }
    expect(items).toEqual([{ a: 1 }, { b: 2 }]);
  });
});

async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error('Expected promise to reject');
}

describe('worker pool', () => {
  const workerScript = createWorkerScript({
    echo: (data: any) => data,
    add: (data: { a: number; b: number }) => data.a + data.b,
    fail: () => {
      throw new Error('handler blew up');
    },
  });

  test('createWorkerScript embeds handlers and message protocol', () => {
    expect(workerScript).toContain('"echo"');
    expect(workerScript).toContain('"add"');
    expect(workerScript).toContain(`self.postMessage({ type: 'ready' })`);
    expect(workerScript).toContain("'Unknown task type: '");
  });

  test('InlineWorkerPool executes tasks and returns results', async () => {
    const pool = new InlineWorkerPool({
      echo: (data: any) => data,
      add: (data: { a: number; b: number }) => data.a + data.b,
      fail: () => {
        throw new Error('handler blew up');
      },
      slow: async (ms: number) => {
        await new Promise((resolve) => setTimeout(resolve, ms));
        return 'slow-done';
      },
    }, { size: 2, taskTimeout: 5000 });

    try {
      expect(await pool.exec<{ a: number; b: number }, number>('add', { a: 2, b: 3 })).toBe(5);
      expect(await pool.run<{ ok: boolean }, { ok: boolean }>('echo', { ok: true })).toEqual({ ok: true });
      expect((await rejection(pool.exec('fail', null))).message).toContain('handler blew up');
      expect((await rejection(pool.exec('unknown', null))).message).toMatch(/Unknown task type/);
    } finally {
      await pool.shutdown();
    }
  });

  test('tasks queue when all workers are busy and are processed in order', async () => {
    const pool = new InlineWorkerPool({
      wait: async (data: { id: number; ms: number }) => {
        await new Promise((resolve) => setTimeout(resolve, data.ms));
        return data.id;
      },
    }, { size: 1, taskTimeout: 5000 });

    try {
      const first = pool.exec<{ id: number; ms: number }, number>('wait', { id: 1, ms: 40 });
      const second = pool.exec<{ id: number; ms: number }, number>('wait', { id: 2, ms: 5 });
      expect(pool.getStats().queuedTasks + pool.getStats().pendingTasks).toBeGreaterThanOrEqual(1);
      const results = await Promise.all([first, second]);
      expect(results).toEqual([1, 2]);
    } finally {
      await pool.shutdown();
    }
  });

  test('task timeout rejects the task and frees the worker', async () => {
    const pool = new InlineWorkerPool({
      wait: async () => {
        await new Promise((resolve) => setTimeout(resolve, 200));
        return 'late';
      },
      ok: () => 'ok',
    }, { size: 1, taskTimeout: 30 });

    try {
      expect((await rejection(pool.exec('wait', null))).message).toContain('Task timeout');
      expect(await pool.exec<null, string>('ok', null)).toBe('ok');
    } finally {
      await pool.shutdown();
    }
  });

  test('queue limit rejects when full and shutdown rejects queued and pending tasks', async () => {
    const pool = new InlineWorkerPool({
      block: async () => {
        await new Promise((resolve) => setTimeout(resolve, 250));
        return 'blocked';
      },
    }, { size: 1, maxQueueSize: 1, taskTimeout: 5000 });

    const running = rejection(pool.exec('block', null));
    const queued = rejection(pool.exec('block', null));
    expect((await rejection(pool.exec('block', null))).message).toContain('Task queue is full');

    await pool.shutdown();
    expect((await running).message).toContain('Worker pool shutdown');
    expect((await queued).message).toContain('Worker pool shutdown');
    expect((await rejection(pool.exec('block', null))).message).toContain('Worker pool is shut down');
  });

  test('getStats reports workers, pending and queued counts', async () => {
    const pool = new InlineWorkerPool({
      wait: async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        return 1;
      },
    }, { size: 2, taskTimeout: 5000 });
    try {
      expect(pool.getStats()).toEqual({
        totalWorkers: 2,
        availableWorkers: 2,
        pendingTasks: 0,
        queuedTasks: 0,
      });
      const p = pool.exec('wait', null);
      expect(pool.getStats().pendingTasks).toBe(1);
      await p;
      expect(pool.getStats().availableWorkers).toBe(2);
    } finally {
      await pool.shutdown();
    }
  });

  test('resize validates size and grows or shrinks the pool', async () => {
    const pool = new InlineWorkerPool({ echo: (data: any) => data }, { size: 2, taskTimeout: 5000 });
    try {
      expect(() => pool.resize(0)).toThrow('Pool size must be at least 1');
      pool.resize(4);
      expect(pool.getStats().totalWorkers).toBe(4);
      pool.resize(2);
      expect(pool.getStats().totalWorkers).toBe(2);
      expect(await pool.exec<string, string>('echo', 'still works')).toBe('still works');
    } finally {
      await pool.shutdown();
    }
  });

  test('BunWorkerPool can be constructed with a file-based worker script', async () => {
    const dir = makeTempDir('orbit-worker-');
    const scriptPath = join(dir, 'worker.js');
    writeFileSync(scriptPath, createWorkerScript({ double: (n: number) => n * 2 }));
    const pool = new BunWorkerPool(scriptPath, { size: 1, taskTimeout: 5000 });
    try {
      expect(await pool.exec<number, number>('double', 21)).toBe(42);
    } finally {
      await pool.shutdown();
    }
  });
});
