# Sub2API Usage for bb

A headless [bb](https://getbb.app) plugin. It shows the usage of a
[Sub2API](https://github.com/Wei-Shaw/sub2api) API key in bb's native Usage
panel, next to Claude and Codex. It also adds `bb sub2api-usage status`.

Sub2API is the gateway behind many Claude and OpenAI API resellers. The plugin
reads the key's `GET /v1/usage` endpoint. That endpoint is free: Sub2API does
not bill for it.

## What you see

| Window | Source in `/v1/usage` | Reset |
| --- | --- | --- |
| Budget | `quota` (the key's total USD quota) | never; the key stops when it is used up |
| 5 hours, Day, Week | `rate_limits` 5h / 1d / 7d (USD) | `reset_at` |
| Day, Week, Month | `subscription` limits (subscription groups) | week: window start + 7 days |

Wallet balance and days until key expiry go to the plan label. A key that is
disabled or invalid shows as unauthenticated. A key whose `expires_at` has
passed shows as expired.

Budget is shown first, so set a quota on the key if you want a dollar budget.
Sub2API counts only spend made after the quota was set. So set it to the
balance you have left, not to the amount you bought. Budget can lag a few
minutes behind the time windows: Sub2API serves the quota from its key cache
(5 minutes by default) but reads the time windows from its database. Without a
quota or rate limits, Sub2API reports only the wallet balance, and the panel
shows no bars.

## Install

```bash
bb plugin install git:github.com/werserk/bb-plugins --plugin sub2api-usage
```

## Configure

The plugin needs three settings. It never stores the key. Instead it runs a
command that prints the key, for example a password-manager CLI:

```bash
bb plugin config sub2api-usage set baseUrl https://api.example.com
bb plugin config sub2api-usage set providerId acp-myreseller
bb plugin config sub2api-usage set keyCommand ~/.local/bin/myreseller-key
bb plugin config sub2api-usage set label "My reseller"
bb plugin reload sub2api-usage
```

- `baseUrl`: the gateway root, without `/v1`.
- `providerId`: the bb provider whose usage this is, for example the
  ACP custom agent you route through the reseller.
- `keyCommand`: an executable run with no arguments. It must print one line
  with the key. A key command can be as small as this:

```bash
#!/usr/bin/env bash
exec op read --no-newline "op://Vault/Item/password"
```

Check the setup:

```bash
bb sub2api-usage status
```

The command exits 0 on a fresh answer. It exits 1 when the key is rejected or
the call failed; it then prints the last known values marked stale. It exits 2
when the plugin is not configured.

## Behaviour

- **Caching.** bb's timer reads reuse a measurement up to 60 s old, and a
  rejected-key answer for 10 minutes. Sub2API rate-limits repeated bad
  authentication. Refresh in the Usage panel always makes a fresh call.
- **Key handling.** The key is cached in memory for 10 minutes and re-read
  after a 401. Error messages are fixed strings and never include the key.
- **Failures.** A failed call keeps the last windows, labelled `stale`.

## Development

`npm ci`, `npm run typecheck`, `npm test`, `npm run build`.
`usage-contract.ts` mirrors bb's `provider-usage.v1` RPC contract.
