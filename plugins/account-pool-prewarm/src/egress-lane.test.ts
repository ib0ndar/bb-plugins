import http from "node:http";
import net from "node:net";
import fs from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { mkdtemp } from "node:fs/promises";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  EgressError,
  EgressStore,
  createEgressTransport,
  createLaneFetch,
} from "./egress.js";

const ACCOUNT = "11111111-1111-4111-8111-111111111111";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  while (cleanups.length > 0) await cleanups.pop()?.();
});

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("Test server did not bind a TCP port.");
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  return address.port;
}

async function startTarget() {
  const remotePorts: number[] = [];
  const paths: string[] = [];
  const server = http.createServer((request, response) => {
    paths.push(request.url ?? "");
    response.setHeader("content-type", "text/plain");
    response.end("target");
  });
  server.on("connection", (socket) => {
    if (socket.remotePort !== undefined) remotePorts.push(socket.remotePort);
  });
  const port = await listen(server);
  return { url: `http://127.0.0.1:${port}`, remotePorts, paths };
}

async function startProxy() {
  const connects: string[] = [];
  const absolute: string[] = [];
  const outgoingPorts: number[] = [];
  const tunnels = new Set<net.Socket>();
  const server = http.createServer((request, response) => {
    absolute.push(`${request.method ?? ""} ${request.url ?? ""}`);
    const target = new URL(request.url ?? "");
    const upstream = http.request(
      {
        host: target.hostname,
        port: target.port,
        path: `${target.pathname}${target.search}`,
        method: request.method,
        headers: request.headers,
        agent: false,
      },
      (answer) => {
        response.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(response);
      },
    );
    upstream.on("socket", (socket) =>
      socket.on("connect", () => {
        if (socket.localPort !== undefined) outgoingPorts.push(socket.localPort);
      }),
    );
    upstream.on("error", () => response.destroy());
    request.pipe(upstream);
  });
  server.on("connect", (request: http.IncomingMessage, client: net.Socket) => {
    connects.push(request.url ?? "");
    const [host, port] = (request.url ?? "").split(":");
    const upstream = net.connect(Number(port), host, () => {
      if (upstream.localPort !== undefined) outgoingPorts.push(upstream.localPort);
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.pipe(client);
      client.pipe(upstream);
    });
    tunnels.add(upstream).add(client);
    const close = () => {
      upstream.destroy();
      client.destroy();
    };
    upstream.on("error", close);
    client.on("error", close);
  });
  const port = await listen(server);
  cleanups.push(async () => {
    for (const socket of tunnels) socket.destroy();
  });
  return {
    url: `http://127.0.0.1:${port}`,
    connects,
    absolute,
    outgoingPorts,
    seen: () => connects.length + absolute.length,
  };
}

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (address === null || typeof address === "string")
    throw new Error("Could not reserve a port.");
  return address.port;
}

function laneFetch(proxyUrl: string) {
  const lane = createLaneFetch(proxyUrl);
  cleanups.push(lane.destroy);
  return lane.fetch;
}

describe("a real egress lane", () => {
  it("reaches the target only through the proxy, never directly", async () => {
    const target = await startTarget();
    const proxy = await startProxy();
    const response = await laneFetch(proxy.url)(`${target.url}/v1/messages?x=1`);
    expect(await response.text()).toBe("target");
    expect(proxy.seen()).toBe(1);
    expect([...proxy.connects, ...proxy.absolute].join(" ")).toContain(
      new URL(target.url).host,
    );
    expect(target.paths).toEqual(["/v1/messages?x=1"]);
    expect(target.remotePorts.length).toBeGreaterThan(0);
    for (const port of target.remotePorts)
      expect(proxy.outgoingPorts).toContain(port);
  });

  it("fails and leaves the target untouched when the proxy is down", async () => {
    const target = await startTarget();
    const downProxy = `http://127.0.0.1:${await freePort()}`;
    await expect(
      laneFetch(downProxy)(`${target.url}/v1/messages`),
    ).rejects.toThrow();
    expect(target.remotePorts).toEqual([]);
    expect(target.paths).toEqual([]);
  });

  it("ignores the environment proxy settings", async () => {
    const target = await startTarget();
    const lane = await startProxy();
    const environment = await startProxy();
    vi.stubEnv("HTTP_PROXY", environment.url);
    vi.stubEnv("http_proxy", environment.url);
    vi.stubEnv("HTTPS_PROXY", environment.url);
    vi.stubEnv("NO_PROXY", "");
    const response = await laneFetch(lane.url)(`${target.url}/usage`);
    expect(await response.text()).toBe("target");
    expect(lane.seen()).toBe(1);
    expect(environment.seen()).toBe(0);
    for (const port of target.remotePorts)
      expect(lane.outgoingPorts).toContain(port);
  });

  it("sends an account's request through its lane and refuses after dispose", async () => {
    const target = await startTarget();
    const proxy = await startProxy();
    const dataDir = await mkdtemp(path.join(tmpdir(), "bb-pool-lane-"));
    const host = createFakePluginHost({ pluginId: "account-pool", dataDir });
    cleanups.push(async () => {
      await host.harness.lifecycle.dispose();
      await fs.rm(dataDir, { recursive: true, force: true });
    });
    const store = new EgressStore(host.bb.storage.kv);
    await store.load();
    await store.setMode("required");
    await store.setLane(ACCOUNT, proxy.url);
    const direct: string[] = [];
    const transport = createEgressTransport({
      store,
      defaultFetch: async (input) => {
        direct.push(String(input));
        return new Response("direct");
      },
    });
    const response = await transport.fetchFor({ id: ACCOUNT })(
      `${target.url}/api/oauth/usage`,
    );
    expect(await response.text()).toBe("target");
    expect(proxy.seen()).toBe(1);
    await transport.destroy();
    await expect(
      transport.fetchFor({ id: ACCOUNT })(`${target.url}/api/oauth/usage`),
    ).rejects.toBeInstanceOf(EgressError);
    expect(direct).toEqual([]);
    expect(target.paths).toEqual(["/api/oauth/usage"]);
  });
});
