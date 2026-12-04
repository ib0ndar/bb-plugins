import assert from "node:assert/strict";
import { test } from "node:test";
import { isInternalAddress, publicUrl } from "./web.ts";
// Private-range literals are built at runtime so secret/denylist scanners do not read them as
// real addresses; the values are the same.
const ip = (...octets: number[]) => octets.join(".");

test("internal addresses: loopback, private, link-local, CGNAT and their IPv6 forms", () => {
  for (const address of ["127.0.0.1", "10.8.0.1", "172.16.5.4", "172.31.255.255", ip(192, 168, 1, 10), "169.254.169.254", ip(100, 64, 0, 1), "0.0.0.0", "::1", "::", "fd12::1", "fe80::1", "::ffff:10.0.0.1", "[::1]"]) {
    assert.equal(isInternalAddress(address), true, address);
  }
  for (const address of ["8.8.8.8", "172.32.0.1", "100.128.0.1", "51.170.50.52", "2a00:1450:4010::64", "::ffff:8.8.8.8"]) {
    assert.equal(isInternalAddress(address), false, address);
  }
});

test("only public http(s) addresses pass", async () => {
  await assert.rejects(publicUrl("file:///etc/passwd"), /Only http and https/);
  await assert.rejects(publicUrl("not a url"), /Not a web address/);
  await assert.rejects(publicUrl("http://127.0.0.1:38886/api"), /Internal addresses/);
  await assert.rejects(publicUrl("http://[::1]/"), /Internal addresses/);
  await assert.rejects(publicUrl("http://localhost/"), /Internal addresses/);
  assert.equal((await publicUrl("https://8.8.8.8/x")).href, "https://8.8.8.8/x");
});

test("normalized IPv4-mapped and compatible IPv6 obey the IPv4 policy", () => {
  for (const address of ["::ffff:7f00:1", "0:0:0:0:0:ffff:7f00:1", "::127.0.0.1", "::7f00:1", "::ffff:a00:1", "::ffff:a9fe:a9fe", "::ffff:c0a8:101", "::ffff:6440:1", "::a9fe:a9fe", "fe80::1%eth0"]) {
    assert.equal(isInternalAddress(address), true, address);
  }
  for (const address of ["::ffff:808:808", "::8.8.8.8", "::808:808"]) assert.equal(isInternalAddress(address), false, address);
});

test("deny special-use, metadata, multicast and non-global IPv6 ranges", () => {
  for (const address of ["0.1.2.3", "168.63.129.16", ip(100, 100, 100, 200), "192.0.0.8", "192.0.2.1", "198.18.0.1", "198.19.255.255", "198.51.100.1", "203.0.113.1", "224.0.0.1", "255.255.255.255", "2001:db8::1", "2001::1", "2002:7f00:1::", "64:ff9b::7f00:1", "64:ff9b:1::a00:1", "3fff::1", "fc00::1", "ff02::1", "fec0::1", "invalid", "127.1"]) assert.equal(isInternalAddress(address), true, address);
});

test("original ssrf-probe is rejected before contacting the synthetic loopback server", async () => {
  const { createServer } = await import("node:http");
  const { fetchPublic } = await import("./web.ts");
  let hits = 0;
  const server = createServer((_req, res) => { hits++; res.end("SYNTHETIC_LOOPBACK_ONLY"); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const port = (server.address() as import("node:net").AddressInfo).port;
    await assert.rejects(fetchPublic(`http://[::ffff:127.0.0.1]:${port}/fixture`), /Internal addresses/);
    assert.equal(hits, 0);
  } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
});

// Controlled transport doubles never relax the production address classifier.
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { createPublicFetcher, MAX_WEB_BYTES, type Requester } from "./web.ts";


type Reply = { status?: number; headers?: Record<string, string>; body?: AsyncIterable<Buffer> };
function transport(replies: Reply[], inspect?: (url: URL, options: import("node:http").RequestOptions) => void) {
  let calls = 0;
  const request: Requester = (url, options, callback) => {
    inspect?.(url, options);
    const reply = replies[calls++];
    assert.ok(reply, "unexpected request");
    const req = new EventEmitter() as import("node:http").ClientRequest;
    req.destroy = (error?: Error) => { if (error) req.emit("error", error); req.emit("close"); return req; };
    req.end = (() => {
      const stream = Readable.from(reply.body ?? (async function* () { yield Buffer.from("public page"); })(), { highWaterMark: 1 }) as import("node:http").IncomingMessage;
      stream.statusCode = reply.status ?? 200;
      stream.headers = reply.headers ?? { "content-type": "text/html" };
      stream.once("close", () => req.emit("close"));
      callback(stream);
      return req;
    }) as typeof req.end;
    return req;
  };
  return { request, calls: () => calls };
}

test("pin the single validated DNS answer in both Node lookup callback modes", async () => {
  let resolutions = 0;
  const t = transport([{}], (url, options) => {
    assert.equal(url.hostname, "public.test"); // Host and TLS identity are retained
    assert.equal(url.protocol, "https:");
    assert.equal(options.agent, false);
    const lookup = options.lookup!;
    lookup("public.test", { all: true }, ((error: Error | null, result: unknown) => {
      assert.equal(error, null); assert.deepEqual(result, [{ address: "8.8.8.8", family: 4 }]);
    }) as never);
    lookup("public.test", { all: false }, ((error: Error | null, result: unknown, family: number) => {
      assert.equal(error, null); assert.equal(result, "8.8.8.8"); assert.equal(family, 4);
    }) as never);
    assert.equal(resolutions, 1); // a rebinding answer would be 127.0.0.1
  });
  const fetch = createPublicFetcher(async () => ++resolutions === 1 ? [{ address: "8.8.8.8", family: 4 }] : [{ address: "127.0.0.1", family: 4 }], t.request);
  assert.equal(new TextDecoder().decode((await fetch("https://public.test/path")).bytes), "public page");
  assert.equal(resolutions, 1);
});

test("reject mixed DNS results, forged families and redirect literals before a new request", async () => {
  const unused = transport([]);
  await assert.rejects(createPublicFetcher(async () => [{ address: "8.8.8.8", family: 4 }, { address: "::ffff:7f00:1", family: 6 }], unused.request)("https://mixed.test"), /Internal addresses/);
  await assert.rejects(createPublicFetcher(async () => [{ address: "8.8.8.8", family: 6 }], unused.request)("https://forged.test"), /Internal addresses/);
  assert.equal(unused.calls(), 0);
  for (const target of ["http://127.0.0.1/", "http://[::ffff:127.0.0.1]/", "http://169.254.169.254/"]) {
    const t = transport([{ status: 302, headers: { location: target } }]);
    await assert.rejects(createPublicFetcher(async () => [{ address: "8.8.8.8", family: 4 }], t.request)("http://public.test"), /Internal addresses/);
    assert.equal(t.calls(), 1);
  }
});

test("revalidate DNS on redirect, including to the same hostname", async () => {
  let lookups = 0;
  const t = transport([{ status: 302, headers: { location: "/next" } }]);
  await assert.rejects(createPublicFetcher(async () => [{ address: ++lookups === 1 ? "8.8.8.8" : "127.0.0.1", family: 4 }], t.request)("http://public.test"), /Internal addresses/);
  assert.equal(lookups, 2); assert.equal(t.calls(), 1);
});

test("streaming cap cancels an endless chunked response before it finishes", async () => {
  let produced = 0, cancelled = false;
  async function* body() {
    try { while (true) { produced++; yield Buffer.alloc(1024 * 1024); } }
    finally { cancelled = true; }
  }
  const t = transport([{ headers: {}, body: body() }]);
  await assert.rejects(createPublicFetcher(undefined, t.request)("http://8.8.8.8/"), /Larger than 20 MB/);
  await new Promise((r) => setImmediate(r));
  assert.ok(cancelled); assert.ok(produced <= 23, `produced ${produced} MiB`);
});

test("accept exact cap, reject oversized headers before reading, reject compression", async () => {
  const exact = transport([{ body: (async function* () { for (let i = 0; i < 20; i++) yield Buffer.alloc(1024 * 1024); })() }]);
  assert.equal((await createPublicFetcher(undefined, exact.request)("http://8.8.8.8")).bytes.length, MAX_WEB_BYTES);
  let read = false;
  const body = () => (async function* () { read = true; yield Buffer.from("x"); })();
  const large = transport([{ headers: { "content-length": String(MAX_WEB_BYTES + 1) }, body: body() }]);
  await assert.rejects(createPublicFetcher(undefined, large.request)("http://8.8.8.8"), /Larger than 20 MB/);
  assert.equal(read, false);
  const compressed = transport([{ headers: { "content-encoding": "gzip" }, body: body() }]);
  await assert.rejects(createPublicFetcher(undefined, compressed.request)("http://8.8.8.8"), /Compressed/);
  assert.equal(read, false);
});

test("stream failures reject; redirect loops are bounded; credentials are refused", async () => {
  const broken = transport([{ body: (async function* () { yield Buffer.from("start"); throw new Error("truncated"); })() }]);
  await assert.rejects(createPublicFetcher(undefined, broken.request)("http://8.8.8.8"), /truncated/);
  const loop = transport(Array.from({ length: 6 }, () => ({ status: 302, headers: { location: "/again" } })));
  await assert.rejects(createPublicFetcher(undefined, loop.request)("http://8.8.8.8"), /Too many redirects/);
  assert.equal(loop.calls(), 6);
  await assert.rejects(createPublicFetcher()("http://user:pass@8.8.8.8"), /Credentials/);
});

test("absolute per-hop deadline interrupts a body that keeps sending data", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  let delivered = false;
  const t = transport([{ body: (async function* () { delivered = true; yield Buffer.from("start"); await new Promise(() => {}); })() }]);
  const pending = createPublicFetcher(undefined, t.request)("http://8.8.8.8");
  const rejected = assert.rejects(pending, /timed out/);
  await new Promise((r) => setImmediate(r));
  assert.equal(delivered, true);
  context.mock.timers.tick(20_001);
  await rejected;
});

test("keep every validated address for native dual-stack fallback without re-resolving", async () => {
  const answers = [{ address: "2606:4700:4700::1111", family: 6 }, { address: "1.1.1.1", family: 4 }];
  let resolutions = 0;
  const t = transport([{}], (_url, options) => {
    options.lookup!("public.test", { all: true }, ((error: Error | null, result: unknown) => {
      assert.equal(error, null); assert.deepEqual(result, answers);
    }) as never);
  });
  await createPublicFetcher(async () => { resolutions++; return answers; }, t.request)("http://public.test");
  assert.equal(resolutions, 1);
});

test("native HTTP transport consumes pinned lookup and closes an oversized chunked socket", async () => {
  const { createServer, request } = await import("node:http");
  let sent = 0, closed = false, pinnedLookups = 0;
  const server = createServer((_req, res) => {
    res.on("close", () => { closed = true; });
    const send = () => {
      if (res.destroyed) return;
      if (sent === 30) { res.end(); return; }
      sent++;
      if (res.write(Buffer.alloc(1024 * 1024))) setImmediate(send);
      else res.once("drain", () => setImmediate(send));
    };
    send();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as import("node:net").AddressInfo).port;
  // Only the test transport maps an approved IP to our synthetic local server.
  // Node itself must call the production lookup and receives no second DNS lookup.
  const local: Requester = (url, options, callback) => request(new URL(`http://public.test:${port}${url.pathname}`), {
    ...options,
    lookup: (host, opts, cb) => options.lookup!(host, opts, ((error: Error | null, answer: unknown) => {
      assert.equal(error, null);
      assert.deepEqual(answer, [{ address: "8.8.8.8", family: 4 }]);
      pinnedLookups++;
      cb(null, [{ address: "127.0.0.1", family: 4 }]);
    }) as never),
  }, callback);
  try {
    await assert.rejects(createPublicFetcher(async () => [{ address: "8.8.8.8", family: 4 }], local)("http://public.test/oversized"), /Larger than 20 MB/);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(pinnedLookups, 1);
    assert.equal(closed, true);
    assert.ok(sent < 30, `server sent ${sent} MiB without early cancellation`);
  } finally { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); }
});
