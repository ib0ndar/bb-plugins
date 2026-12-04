// A plugin delivery's identity on stock bb: one agent-only text part this plugin adds to the message it sends.
// Stock messages carry no plugin metadata, so the reason and delivery id travel in the input itself. `originPluginId`
// and `visibility:"agent-only"` are not proof: any SDK or CLI client may set both on `POST /threads/:id/send`, and only
// plugin-API sends have the field forced. The proof is an HMAC of the descriptor under a per-install key that lives only
// in this plugin's KV (`DELIVERY_KEY_KV`, listed as `KV_KEYS.deliveryKey`); a descriptor without a valid MAC is no descriptor, and its request is
// classified like any other. The recipient agent sees its own descriptor, so it could resend one verbatim: that repeats
// an existing reason and delivery id (which delivery de-duplication already keys on), never mints a new one. The key
// stops API clients only: a process running as the same OS user can read it from `plugin_kv` in the database file. Like
// a replay, a forged descriptor then yields at most a non-owner (internal or reminder) classification, never owner authority.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

export const PLUGIN_ID = 'wprojects';
/** Equals `KV_KEYS.deliveryKey`; kept here so lab e2e can import this module under plain Node (no extensionless imports). */
export const DELIVERY_KEY_KV = 'delivery-key';
const KEY = 'wprojectsDelivery';
const MAC = /^[A-Za-z0-9_-]{43}$/;
const descriptorSchema = z.object({ version: z.literal(1), reason: z.string().regex(/^[a-z0-9-]{1,64}$/), deliveryId: z.string().max(300).optional(), mac: z.string().regex(MAC) }).strict();
export type DeliveryDescriptor = { version: 1; reason: string; deliveryId?: string };

let key: Buffer | undefined;
/** Sets the key (startup, tests, and lab e2e that read a lab's own KV). */
export function useDeliveryKey(secret: string | undefined): void {
  if (secret !== undefined && !/^[A-Za-z0-9_-]{43}$/.test(secret)) throw new Error('invalid delivery key');
  key = secret === undefined ? undefined : Buffer.from(secret, 'base64url');
}
/** Loads the per-install key, creating it once. Runs before anything sends or classifies; until then no descriptor verifies. */
export async function loadDeliveryKey(kv: { get<T>(key: string): Promise<T | null | undefined>; set(key: string, value: unknown): Promise<void> }): Promise<void> {
  let secret = await kv.get<string>(DELIVERY_KEY_KV);
  if (typeof secret !== 'string') { await kv.set(DELIVERY_KEY_KV, randomBytes(32).toString('base64url')); secret = await kv.get<string>(DELIVERY_KEY_KV) ?? undefined; }
  useDeliveryKey(secret ?? undefined);
}
const sign = (k: Buffer, d: DeliveryDescriptor) => createHmac('sha256', k).update(JSON.stringify([d.version, d.reason, d.deliveryId ?? null])).digest();

export function descriptorPart(d: Omit<DeliveryDescriptor, 'version'>) {
  if (!key) throw new Error('WProjects delivery key is not loaded');
  const body: DeliveryDescriptor = { version: 1, reason: d.reason, ...(d.deliveryId !== undefined ? { deliveryId: d.deliveryId } : {}) };
  return { type: 'text' as const, text: JSON.stringify({ [KEY]: { ...body, mac: sign(key, body).toString('base64url') } }), mentions: [], visibility: 'agent-only' as const };
}
const partSchema = z.object({ type: z.literal('text'), text: z.string(), visibility: z.literal('agent-only') }).passthrough();
/** The verified descriptor among input parts, or undefined (none, malformed, unsigned, forged, or no key loaded). */
export function partsDescriptor(parts: unknown): DeliveryDescriptor | undefined {
  if (!Array.isArray(parts) || !key) return undefined;
  for (const raw of parts) {
    const part = partSchema.safeParse(raw);
    if (!part.success || !part.data.text.includes(KEY)) continue;
    let found;
    try { found = descriptorSchema.safeParse((JSON.parse(part.data.text) as Record<string, unknown>)[KEY]); } catch { continue; }
    if (!found.success) continue;
    const { mac, ...body } = found.data, given = Buffer.from(mac, 'base64url'), want = sign(key, body);
    if (given.length === want.length && timingSafeEqual(given, want)) return body;
  }
  return undefined;
}
/** The verified descriptor of a turn request (`input`) or queue row (`content`) this plugin sent; undefined for anything else. */
export function deliveryDescriptor(data: unknown): DeliveryDescriptor | undefined {
  if (!data || typeof data !== 'object') return undefined;
  const row = data as { originPluginId?: unknown; input?: unknown; content?: unknown };
  return row.originPluginId === PLUGIN_ID ? partsDescriptor(row.input ?? row.content) : undefined;
}
/** True for a descriptor-shaped part, verified or not: readers of message text skip it either way. */
export function isDescriptorPart(part: unknown): boolean {
  const p = partSchema.safeParse(part);
  if (!p.success || !p.data.text.includes(KEY)) return false;
  try { return typeof (JSON.parse(p.data.text) as Record<string, unknown>)[KEY] === 'object'; } catch { return false; }
}
