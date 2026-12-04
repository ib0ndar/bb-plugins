import type {
  Account,
  AccountSummary,
  ParentAccountsStatus,
  HubTokenSummary,
  PoolProvider,
  PoolStatus,
  RoutedThreadStatus,
} from "./contracts.js";
import type { AccountAddInput } from "./contracts.js";
import type { AccountPoolHub } from "./hub.js";
import type {
  AccountStage,
  AccountStore,
  HubTokenStore,
  QuotaStore,
  RoutingStore,
} from "./store.js";
import { LOGIN_LANE_REQUIRED, type EgressStore } from "./egress.js";
import {
  parseEgressProxy,
  sharedLanes,
  type EgressMode,
  type EgressStatus,
} from "./egress-contract.js";
import type { ClaudeOAuthAccount } from "./oauth-login.js";
import type { CodexDeviceAccount } from "./codex-device-login.js";

interface PoolHost {
  id: string;
  name: string;
}

interface PoolProviderState {
  providerId: string;
  status: string;
  planLabel: string | null;
}

const ROUTED_WINDOW_MS = 24 * 60 * 60 * 1_000;

export class PoolOperations {
  constructor(
    private readonly accounts: AccountStore,
    private readonly quotas: QuotaStore,
    private readonly hub: AccountPoolHub,
    private readonly hubTokens: HubTokenStore,
    private readonly routing: RoutingStore,
    private readonly egress: EgressStore,
    private readonly listHosts: () => Promise<PoolHost[]>,
    private readonly providerStates: (
      hostId: string,
    ) => Promise<PoolProviderState[]>,
    private readonly now: () => number = Date.now,
    private readonly onAccountsChanged: () => void = () => {},
    private readonly onAccountEnabled: (
      accountId: string,
    ) => Promise<void> = async () => {},
    private readonly parentStatus: () => Promise<
      PoolStatus["parent"]
    > = async () => null,
    // Why a machine cannot hold a hub token at all (a worker), or null.
    private readonly tokenDeniedReason: (
      hostId: string,
    ) => string | null = () => null,
    private readonly readParentAccounts: () => Promise<ParentAccountsStatus | null> = async () =>
      null,
  ) {}

  ping(id: string, diagnostic = false) {
    return this.hub.ping(id, diagnostic);
  }

  // API keys only. OAuth accounts come from the hub's own logins (addOAuth,
  // addCodexOAuth); a CLI's live login is never imported.
  async add(input: AccountAddInput): Promise<Account> {
    const stage = this.stageLane(input.egressProxy);
    const account = await this.accounts.add(
      {
        provider: input.provider,
        kind: "api-key",
        label:
          input.label ??
          (input.provider === "claude" ? "Claude API key" : "OpenAI API key"),
        email: null,
        accountUuid: null,
        subscriptionType: null,
        rateLimitTier: null,
        enabled: true,
        priority: input.priority,
      },
      { kind: "api-key", apiKey: input.source.apiKey },
      stage,
    );
    this.onAccountsChanged();
    await this.onAccountEnabled(account.id);
    return account;
  }

  async addOAuth(
    authenticated: ClaudeOAuthAccount,
    egressProxy: string | null,
  ): Promise<Account> {
    const stage = this.stageLane(egressProxy);
    const account = await this.accounts.add(
      {
        provider: "claude",
        kind: "oauth",
        label: authenticated.label,
        email: authenticated.email,
        accountUuid: authenticated.accountUuid,
        subscriptionType: authenticated.subscriptionType,
        rateLimitTier: authenticated.rateLimitTier,
        enabled: true,
        priority: 100,
      },
      {
        kind: "oauth",
        accessToken: authenticated.accessToken,
        refreshToken: authenticated.refreshToken,
        expiresAt: authenticated.expiresAt,
      },
      stage,
    );
    this.onAccountsChanged();
    await this.onAccountEnabled(account.id);
    return account;
  }

  async addCodexOAuth(
    authenticated: CodexDeviceAccount,
    egressProxy: string | null,
  ): Promise<AccountSummary> {
    const stage = this.stageLane(egressProxy);
    const account = await this.accounts.add(
      {
        provider: "codex",
        kind: "oauth",
        label: authenticated.label,
        email: authenticated.email,
        accountUuid: null,
        codexAccountId: authenticated.accountId,
        subscriptionType: null,
        rateLimitTier: null,
        enabled: true,
        priority: 100,
      },
      {
        kind: "oauth",
        accessToken: authenticated.accessToken,
        refreshToken: authenticated.refreshToken,
        idToken: authenticated.idToken,
        expiresAt: authenticated.expiresAt,
      },
      stage,
    );
    this.onAccountsChanged();
    await this.onAccountEnabled(account.id);
    const summary = (await this.list()).find((item) => item.id === account.id);
    if (summary === undefined) {
      throw new Error("Added Codex account could not be read back.");
    }
    return summary;
  }

  private stageLane(egressProxy: string | null): AccountStage | undefined {
    const lane = egressProxy === null ? null : parseEgressProxy(egressProxy);
    if (lane === null) {
      if (this.egress.mode() === "required")
        throw new Error(LOGIN_LANE_REQUIRED);
      return undefined;
    }
    return {
      before: (account) => this.egress.setLane(account.id, lane),
      undo: (account) => this.egress.setLane(account.id, null),
    };
  }

  async list(): Promise<AccountSummary[]> {
    return (await this.status()).accounts;
  }

  async remove(id: string): Promise<boolean> {
    const removed = await this.accounts.remove(id);
    if (removed) {
      this.quotas.remove(id);
      await this.egress.setLane(id, null);
      this.onAccountsChanged();
    }
    return removed;
  }

  async setEgress(
    id: string,
    egressProxy: string | null,
  ): Promise<AccountSummary | null> {
    if ((await this.accounts.get(id)) === null) return null;
    await this.egress.setLane(id, egressProxy);
    this.onAccountsChanged();
    return (await this.list()).find((account) => account.id === id) ?? null;
  }

  async egressStatus(): Promise<EgressStatus> {
    return (await this.status()).egress;
  }

  async setEgressMode(mode: EgressMode): Promise<EgressStatus> {
    await this.egress.setMode(mode);
    this.onAccountsChanged();
    return this.egressStatus();
  }

  async enable(id: string): Promise<Account | null> {
    const account = await this.accounts.setEnabled(id, true);
    if (account === null) return null;
    const quota = this.quotas.get(id);
    this.quotas.put({ ...quota, error: null, heldUntil: null });
    this.onAccountsChanged();
    await this.onAccountEnabled(account.id);
    return account;
  }

  async disable(id: string): Promise<Account | null> {
    const account = await this.accounts.setEnabled(id, false);
    if (account !== null) this.onAccountsChanged();
    return account;
  }

  async setPriority(id: string, priority: number): Promise<Account | null> {
    const account = await this.accounts.setPriority(id, priority);
    if (account !== null) this.onAccountsChanged();
    return account;
  }

  async reorder(provider: PoolProvider, accountIds: string[]): Promise<void> {
    await this.accounts.reorder(provider, accountIds);
    this.onAccountsChanged();
  }

  async refreshUsage(id: string): Promise<AccountSummary | null> {
    if ((await this.accounts.get(id)) === null) return null;
    await this.hub.refreshUsage(id, true);
    this.onAccountsChanged();
    return (
      (await this.status()).accounts.find((account) => account.id === id) ??
      null
    );
  }

  async setRouting(provider: PoolProvider, enabled: boolean): Promise<void> {
    await this.routing.setProviderEnabled(provider, enabled);
    this.onAccountsChanged();
  }

  isRoutingEnabled(provider: PoolProvider): Promise<boolean> {
    return this.routing.isProviderEnabled(provider);
  }

  async status(
    { includeParentAccounts = false }: { includeParentAccounts?: boolean } = {},
  ): Promise<PoolStatus> {
    const hosts = await this.listHosts();
    await this.hubTokens.prune(hosts.map((host) => host.id));
    const [status, parentAccounts] = await Promise.all([
      this.hub.status(),
      includeParentAccounts ? this.readParentAccounts() : null,
    ]);
    const hostNames = new Map(hosts.map((host) => [host.id, host.name]));
    const [claude, codex] = await Promise.all([
      this.routing.isProviderEnabled("claude"),
      this.routing.isProviderEnabled("codex"),
    ]);
    return {
      ...status,
      hosts: status.hosts.map((token) => ({
        ...token,
        hostName: hostNames.get(token.hostId) ?? null,
      })),
      accounts: status.accounts.map((account) => ({
        ...account,
        lastUsedHostName:
          account.lastUsedHostId === null
            ? null
            : (hostNames.get(account.lastUsedHostId) ?? null),
      })),
      routing: { claude, codex },
      parent: await this.parentStatus(),
      ...(parentAccounts === null ? {} : { parentAccounts }),
      egress: {
        mode: this.egress.mode(),
        sharedLanes: sharedLanes(status.accounts),
      },
    };
  }

  async rotateToken(machine: string): Promise<HubTokenSummary> {
    const hosts = await this.listHosts();
    const matches = hosts.filter(
      (host) => host.id === machine || host.name === machine,
    );
    if (matches.length === 0)
      throw new Error(`Machine ${machine} does not exist.`);
    if (matches.length > 1)
      throw new Error(`Machine name ${machine} matches more than one host.`);
    const host = matches[0];
    if (host === undefined)
      throw new Error(`Machine ${machine} does not exist.`);
    const denied = this.tokenDeniedReason(host.id);
    if (denied !== null) throw new Error(denied);
    const token = await this.hubTokens.rotate(host.id);
    return { ...token, hostName: host.name };
  }

  async setBypass(
    threadId: string,
    bypassed: boolean,
  ): Promise<{
    threadId: string;
    bypassed: boolean;
  }> {
    await this.routing.setBypassed(threadId, bypassed);
    return { threadId, bypassed };
  }

  async hasUsableEnabledAccount(provider: PoolProvider): Promise<boolean> {
    for (const account of await this.accounts.list()) {
      if (
        !account.enabled ||
        account.provider !== provider ||
        (account.provider === "claude" &&
          this.quotas.get(account.id).accessBlocked !== null)
      )
        continue;
      try {
        await this.accounts.readSecret(account.id);
        return true;
      } catch {
        continue;
      }
    }
    return false;
  }

  async routesOnlyApiKeys(provider: PoolProvider): Promise<boolean> {
    let usable = false;
    for (const account of await this.accounts.list()) {
      if (
        !account.enabled ||
        account.provider !== provider ||
        !this.egress.canEgress(account.id) ||
        (account.provider === "claude" &&
          this.quotas.get(account.id).accessBlocked !== null)
      )
        continue;
      try {
        await this.accounts.readSecret(account.id);
      } catch {
        continue;
      }
      if (account.kind !== "api-key") return false;
      usable = true;
    }
    return usable;
  }

  async routedThreadsWithoutLocalLogin(): Promise<RoutedThreadStatus[]> {
    const routed = await this.routing.listRoutedSince(
      this.now() - ROUTED_WINDOW_MS,
    );
    const [hosts, statesByHost] = await Promise.all([
      this.listHosts(),
      Promise.all(
        [...new Set(routed.map((entry) => entry.hostId))].map(
          async (hostId) => ({
            hostId,
            states: await this.providerStates(hostId).catch(() => []),
          }),
        ),
      ),
    ]);
    const hostNames = new Map(hosts.map((host) => [host.id, host.name]));
    const localStateByHost = new Map(
      statesByHost.map(({ hostId, states }) => [
        hostId,
        states.find((state) => state.providerId === "claude-code") ?? null,
      ]),
    );
    return routed.flatMap((entry) => {
      const state = localStateByHost.get(entry.hostId);
      const status =
        state?.status === "ready" && state.planLabel === "Proxied"
          ? "proxied"
          : state?.status;
      if (
        status !== "unauthenticated" &&
        status !== "expired" &&
        status !== "proxied"
      )
        return [];
      return [
        {
          ...entry,
          hostName: hostNames.get(entry.hostId) ?? null,
          localClaudeStatus: status,
        },
      ];
    });
  }
}
