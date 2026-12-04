import { PluginCliError, cliCommand } from "@get-bb/plugin-sdk";
import type { AccountSummary } from "./contracts.js";
import {
  accountEgressInputSchema,
  egressModeSchema,
  type EgressStatus,
} from "./egress-contract.js";
import type { PoolOperations } from "./operations.js";

export const EGRESS_OPTION = {
  type: "string",
  placeholder: "url",
  aliases: ["egress-proxy", "lane"],
  description:
    "HTTP proxy lane this account's traffic leaves through, as http://host:port. Every request of the account (and of its login) goes only through it",
} as const;

export function egressWarnings(
  egress: EgressStatus,
  accounts: readonly AccountSummary[],
): string[] {
  const labels = new Map(accounts.map((account) => [account.id, account.label]));
  const lines = egress.sharedLanes.map(
    (lane) =>
      `Warning: ${lane.accountIds.map((id) => labels.get(id) ?? id).join(", ")} share egress lane ${lane.egressProxy}, so the provider sees them leave from one address.`,
  );
  const laneless = accounts.filter(
    (account) => account.enabled && account.egressProxy === null,
  );
  if (egress.mode === "required" && laneless.length > 0)
    lines.push(
      `Egress is required: ${laneless.length} enabled account${laneless.length === 1 ? " has" : "s have"} no egress lane and ${laneless.length === 1 ? "is" : "are"} not used.`,
    );
  return lines;
}

export function formatEgress(
  egress: EgressStatus,
  accounts: readonly AccountSummary[],
): string {
  return [`Egress: ${egress.mode}`, ...egressWarnings(egress, accounts)].join(
    "\n",
  );
}

export function parseEgressMode(value: string) {
  const parsed = egressModeSchema.safeParse(value);
  if (!parsed.success)
    throw new PluginCliError("egress must be required or optional.", {
      code: "invalid_value",
    });
  return parsed.data;
}

function json(value: object): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

export function createEgressCommands(operations: PoolOperations) {
  return {
    "account egress": cliCommand({
      summary: "Set or clear the HTTP proxy lane one account's traffic leaves through",
      description:
        "Every request made for the account (inference, ping, token refresh, usage and profile reads) goes only through its lane; a lane that is down fails the request, never a direct connection. `none` clears the lane: the account then uses this machine's own connection, or is not used while `bb pool config set egress required` is on.",
      positionals: [
        {
          name: "id",
          description: "Account UUID from `bb pool account list`",
          required: true,
        },
        {
          name: "lane",
          description: "http://host:port, or none to clear",
          required: true,
        },
      ],
      options: {
        json: { type: "boolean", description: "Emit machine-readable JSON" },
      },
      run: async (input) => {
        const lane = input.positionals.lane;
        const parsed = accountEgressInputSchema.safeParse({
          id: input.positionals.id,
          egressProxy: lane === "none" ? null : lane,
        });
        if (!parsed.success)
          throw new PluginCliError(
            parsed.error.issues[0]?.message ?? "Invalid egress lane.",
            { code: "invalid_value" },
          );
        const account = await operations.setEgress(
          parsed.data.id,
          parsed.data.egressProxy,
        );
        if (account === null)
          throw new PluginCliError(`Account ${parsed.data.id} does not exist.`, {
            code: "account_not_found",
          });
        const status = await operations.status();
        const warnings = egressWarnings(status.egress, status.accounts);
        return {
          exitCode: 0,
          stdout: input.options.json
            ? json({ ok: true, account, egress: status.egress })
            : `${[
                account.egressProxy === null
                  ? `Cleared the egress lane of ${account.label} (${account.id}).`
                  : `${account.label} (${account.id}) now leaves through ${account.egressProxy}.`,
                ...warnings,
              ].join("\n")}\n`,
        };
      },
    }),
  };
}
