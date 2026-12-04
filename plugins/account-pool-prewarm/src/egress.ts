import { ProxyAgent, fetch as undiciFetch } from "undici";
import { z } from "zod";
import type { PluginKvStorage } from "@get-bb/plugin-sdk";
import {
  egressModeSchema,
  parseEgressProxy,
  type EgressMode,
} from "./egress-contract.js";

const LANE_PREFIX = "egress-lane:";
const MODE_KEY = "egress-mode";

export class EgressError extends Error {
  readonly code = "EGRESS_REFUSED";
}

export interface LaneFetch {
  fetch: typeof fetch;
  destroy: () => Promise<void>;
}

export type CreateLaneFetch = (proxyUrl: string) => LaneFetch;

type Lane = { kind: "lane"; url: string } | { kind: "invalid" };

export class EgressStore {
  private readonly lanes = new Map<string, Lane>();
  private currentMode: EgressMode = "optional";

  constructor(
    private readonly kv: PluginKvStorage,
    private readonly warn: (message: string) => void = () => {},
  ) {}

  async load(): Promise<void> {
    this.lanes.clear();
    for (const key of await this.kv.list(LANE_PREFIX)) {
      const accountId = key.slice(LANE_PREFIX.length);
      const stored = z.string().safeParse(await this.kv.get(key));
      try {
        if (!stored.success) throw new Error("not a string");
        this.lanes.set(accountId, {
          kind: "lane",
          url: parseEgressProxy(stored.data),
        });
      } catch {
        this.lanes.set(accountId, { kind: "invalid" });
        this.warn(
          `Account Pooler account ${accountId} has an unreadable egress lane; its requests are refused until the lane is set again.`,
        );
      }
    }
    const mode = await this.kv.get(MODE_KEY);
    const parsed = egressModeSchema.safeParse(mode);
    if (mode === undefined) this.currentMode = "optional";
    else if (parsed.success) this.currentMode = parsed.data;
    else {
      this.currentMode = "required";
      this.warn(
        "Account Pooler egress mode is unreadable; treating it as required.",
      );
    }
  }

  mode(): EgressMode {
    return this.currentMode;
  }

  async setMode(mode: EgressMode): Promise<EgressMode> {
    const next = egressModeSchema.parse(mode);
    await this.kv.set(MODE_KEY, next);
    this.currentMode = next;
    return next;
  }

  lane(accountId: string): Lane | null {
    return this.lanes.get(accountId) ?? null;
  }

  laneOf(accountId: string): string | null {
    const lane = this.lanes.get(accountId);
    return lane?.kind === "lane" ? lane.url : null;
  }

  canEgress(accountId: string): boolean {
    return this.refusal(accountId) === null;
  }

  refusal(accountId: string): string | null {
    const lane = this.lanes.get(accountId);
    if (lane?.kind === "invalid")
      return "its stored egress lane is unreadable; set it again with `bb pool account egress <id> <http://host:port|none>`";
    if (lane === undefined && this.currentMode === "required")
      return "egress is required and it has no egress lane";
    return null;
  }

  async setLane(accountId: string, proxyUrl: string | null): Promise<void> {
    const key = `${LANE_PREFIX}${z.string().uuid().parse(accountId)}`;
    if (proxyUrl === null) {
      await this.kv.delete(key);
      this.lanes.delete(accountId);
      return;
    }
    const url = parseEgressProxy(proxyUrl);
    await this.kv.set(key, url);
    this.lanes.set(accountId, { kind: "lane", url });
  }
}

export function createLaneFetch(proxyUrl: string): LaneFetch {
  const dispatcher = new ProxyAgent({
    uri: parseEgressProxy(proxyUrl),
    allowH2: false,
  });
  const laneFetch: typeof fetch = (input, init) => {
    if (input instanceof Request)
      return Promise.reject(
        new TypeError("Egress lanes take a URL, not a Request."),
      );
    return undiciFetch(String(input), {
      ...init,
      dispatcher,
    } as Parameters<typeof undiciFetch>[1]) as unknown as Promise<Response>;
  };
  return { fetch: laneFetch, destroy: () => dispatcher.destroy() };
}

function refused(message: string): typeof fetch {
  return () => Promise.reject(new EgressError(message));
}

export interface LoginEgress {
  required(): boolean;
  fetchVia(proxyUrl: string | null): typeof fetch;
}

export const LOGIN_LANE_REQUIRED =
  "Egress is required: start the login with an egress lane (--egress http://host:port).";

export function loginEgress(
  egress: LoginEgress | undefined,
  base: typeof fetch,
): LoginEgress {
  return (
    egress ?? {
      required: () => false,
      fetchVia: (proxyUrl) =>
        proxyUrl === null
          ? base
          : refused("This login has no egress transport for its lane."),
    }
  );
}

export function startLoginLane(
  egress: LoginEgress,
  proxyUrl: string | null | undefined,
): string | null {
  const lane = proxyUrl == null ? null : parseEgressProxy(proxyUrl);
  if (lane === null && egress.required()) throw new Error(LOGIN_LANE_REQUIRED);
  return lane;
}

export interface EgressTransport {
  fetchFor(account: { id: string }): typeof fetch;
  fetchVia(proxyUrl: string | null): typeof fetch;
  destroy(): Promise<void>;
}

export function createEgressTransport(options: {
  store: EgressStore;
  defaultFetch: typeof fetch;
  createLaneFetch?: CreateLaneFetch;
}): EgressTransport {
  const create = options.createLaneFetch ?? createLaneFetch;
  const agents = new Map<string, LaneFetch>();
  let destroyed = false;
  const laneFetch = (url: string): typeof fetch => {
    if (destroyed) return refused("The Account Pooler egress lanes are closed.");
    let agent = agents.get(url);
    if (agent === undefined) {
      agent = create(url);
      agents.set(url, agent);
    }
    return agent.fetch;
  };
  const fetchVia = (proxyUrl: string | null): typeof fetch => {
    if (proxyUrl !== null) return laneFetch(parseEgressProxy(proxyUrl));
    return options.store.mode() === "required"
      ? refused(
          "Egress is required and this request has no egress lane, so it was not sent.",
        )
      : options.defaultFetch;
  };
  const current = (accountId: string): typeof fetch => {
    const lane = options.store.lane(accountId);
    if (lane?.kind === "invalid")
      return refused(
        "This account's stored egress lane is unreadable, so the request was not sent.",
      );
    return fetchVia(lane?.url ?? null);
  };
  return {
    fetchFor: (account) => (input, init) => {
      try {
        return current(account.id)(input, init);
      } catch (error) {
        return Promise.reject(error);
      }
    },
    fetchVia,
    destroy: async () => {
      destroyed = true;
      const closing = [...agents.values()];
      agents.clear();
      await Promise.all(closing.map((agent) => agent.destroy()));
    },
  };
}
