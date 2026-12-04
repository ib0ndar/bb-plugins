// Public web resources for the device viewer. Resolve once, validate every
// address, then pin the connection; never resolve the name again when dialing.
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { request as httpRequest, type RequestOptions, type ClientRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";

export const MAX_WEB_BYTES = 20 * 1024 * 1024;
const TIMEOUT_MS = 20_000;
const MAX_REDIRECTS = 5;
const USER_AGENT = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36";
export class WebError extends Error {}

type Address = { address: string; family: number };
type Resolver = (host: string) => Promise<Address[]>;
export type Requester = (url: URL, options: RequestOptions, callback: (response: IncomingMessage) => void) => ClientRequest;
const resolveHost: Resolver = (host) => lookup(host, { all: true });
const nodeRequest: Requester = (url, options, callback) => (url.protocol === "https:" ? httpsRequest : httpRequest)(url, options, callback);

/** Parse validated IPs into bytes; never classify textual prefixes. */
function ipBytes(raw: string): number[] | null {
  let ip = raw.replace(/^\[|\]$/g, "");
  if (ip.includes("%")) return null; // scoped interfaces are never public targets
  const family = isIP(ip);
  if (family === 4) return ip.split(".").map(Number);
  if (family !== 6) return null;
  if (ip.includes(".")) {
    const last = ip.lastIndexOf(":");
    const v4 = ip.slice(last + 1).split(".").map(Number);
    ip = ip.slice(0, last + 1) + ((v4[0]! << 8) | v4[1]!).toString(16) + ":" + ((v4[2]! << 8) | v4[3]!).toString(16);
  }
  const halves = ip.split("::");
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves[1] ? halves[1].split(":") : [];
  const words = halves.length === 1 ? left : [...left, ...Array(8 - left.length - right.length).fill("0"), ...right];
  return words.flatMap((word) => { const n = parseInt(word, 16); return [n >>> 8, n & 255]; });
}

function prefix(bytes: number[], network: number[], bits: number): boolean {
  for (let i = 0; bits > 0; i++, bits -= 8) {
    const mask = (0xff << Math.max(0, 8 - bits)) & 0xff;
    if ((bytes[i]! & mask) !== ((network[i] ?? 0) & mask)) return false;
  }
  return true;
}

// Conservative public-address policy: special-use ranges are not web targets.
const V4_DENIED: [number[], number][] = [
  [[0], 8], [[10], 8], [[100, 64], 10], [[127], 8], [[169, 254], 16], [[172, 16], 12],
  [[192, 0, 0], 24], [[192, 0, 2], 24], [[192, 88, 99], 24], [[192, 168], 16],
  [[198, 18], 15], [[198, 51, 100], 24], [[203, 0, 113], 24], [[224], 4], [[240], 4],
  [[168, 63, 129, 16], 32], // Azure platform/metadata service
];

/** Internal includes invalid, special-use and transitional addresses. */
export function isInternalAddress(address: string): boolean {
  const bytes = ipBytes(address);
  if (!bytes) return true;
  if (bytes.length === 4) return V4_DENIED.some(([net, bits]) => prefix(bytes, net, bits));
  // IPv4-compatible ::/96 and mapped ::ffff:0:0/96 share the IPv4 policy.
  if (bytes.slice(0, 10).every((b) => b === 0) &&
      ((bytes[10] === 0 && bytes[11] === 0) || (bytes[10] === 255 && bytes[11] === 255))) {
    return isInternalAddress(bytes.slice(12).join("."));
  }
  // Only global unicast 2000::/3. This also excludes ULA, link/site-local,
  // multicast, unspecified, NAT64 and other translation/reserved prefixes.
  return !prefix(bytes, [0x20], 3) ||
    prefix(bytes, [0x20, 0x01, 0x00], 23) || // IETF special-use (including Teredo)
    prefix(bytes, [0x20, 0x01, 0x0d, 0xb8], 32) || // documentation
    prefix(bytes, [0x20, 0x02], 16) || // 6to4 can carry an internal IPv4
    prefix(bytes, [0x3f, 0xff], 20); // documentation
}

async function publicTarget(raw: string, resolve: Resolver): Promise<{ url: URL; addresses: Address[] }> {
  let url: URL;
  try { url = new URL(raw); } catch { throw new WebError(`Not a web address: ${raw}`); }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new WebError(`Only http and https pages open here: ${raw}`);
  if (url.username || url.password) throw new WebError("Credentials in web addresses are not allowed.");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const family = isIP(host);
  const addresses = family ? [{ address: host, family }] : await resolve(host).catch(() => []);
  if (!addresses.length) throw new WebError(`Host not found: ${url.hostname}`);
  if (addresses.some((a) => isInternalAddress(a.address) || isIP(a.address) !== a.family)) {
    throw new WebError(`Internal addresses don't open here: ${url.hostname}`);
  }
  return { url, addresses };
}

/** Validation-only helper; fetching must use the same resolution for dialing. */
export async function publicUrl(raw: string): Promise<URL> {
  return (await publicTarget(raw, resolveHost)).url;
}

function requestPage(url: URL, addresses: Address[], request: Requester): Promise<{ bytes: Uint8Array; contentType: string; location?: string }> {
  let timer: ReturnType<typeof setTimeout>;
  return new Promise<{ bytes: Uint8Array; contentType: string; location?: string }>((resolve, reject) => {
    // URL retains the original Host and TLS servername/certificate identity.
    // agent:false prevents reuse of a socket created for another resolution.
    const req = request(url, {
      agent: false,
      lookup: (_host, options, callback) => {
        if (options.all) callback(null, addresses);
        else callback(null, addresses[0]!.address, addresses[0]!.family);
      },
      headers: { "user-agent": USER_AGENT, accept: "text/html,application/xhtml+xml,*/*;q=0.8", "accept-language": "ru,en;q=0.8", "accept-encoding": "identity" },
    }, (response) => {
      void (async () => {
        try {
          const status = response.statusCode ?? 0;
          const location = response.headers.location;
          if (status >= 300 && status < 400 && location) {
            response.destroy();
            resolve({ bytes: new Uint8Array(), contentType: "", location });
            return;
          }
          if (status < 200 || status >= 300) throw new WebError(`HTTP ${status}: ${url.href}`);
          const encoding = response.headers["content-encoding"];
          if (encoding && encoding.toLowerCase() !== "identity") throw new WebError("Compressed web responses are not supported.");
          const tooLarge = () => new WebError(`Larger than ${MAX_WEB_BYTES / 1024 / 1024} MB: ${url.href}`);
          if (Number(response.headers["content-length"] ?? 0) > MAX_WEB_BYTES) throw tooLarge();
          const chunks: Buffer[] = [];
          let size = 0;
          for await (const chunk of response) {
            const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            size += bytes.byteLength;
            if (size > MAX_WEB_BYTES) throw tooLarge(); // refuse before retaining the chunk
            chunks.push(bytes);
          }
          resolve({ bytes: new Uint8Array(Buffer.concat(chunks, size)), contentType: response.headers["content-type"] ?? "" });
        } catch (error) {
          response.destroy();
          req.destroy();
          reject(error);
        }
      })();
    });
    // Absolute per-hop deadline includes headers and body, even slow-drip data.
    timer = setTimeout(() => req.destroy(new WebError("Web request timed out.")), TIMEOUT_MS);
    req.on("error", reject);
    req.end();
  }).finally(() => clearTimeout(timer));
}

/** Dependency seam for deterministic DNS/transport tests; production uses Node directly. */
export function createPublicFetcher(resolve: Resolver = resolveHost, request: Requester = nodeRequest) {
  return async (raw: string): Promise<{ bytes: Uint8Array; contentType: string; finalUrl: string }> => {
    let next = raw;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const { url, addresses } = await publicTarget(next, resolve);
      const page = await requestPage(url, addresses, request);
      if (page.location) { next = new URL(page.location, url).href; continue; }
      return { bytes: page.bytes, contentType: page.contentType, finalUrl: url.href };
    }
    throw new WebError(`Too many redirects: ${raw}`);
  };
}

export const fetchPublic = createPublicFetcher();
