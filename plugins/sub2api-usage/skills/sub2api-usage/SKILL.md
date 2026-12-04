---
name: sub2api-usage
description: "Check a Sub2API reseller key's dollar budget, spend limits and status, the usage shown in bb's Usage for its configured provider."
---
# Sub2API Usage

`bb sub2api-usage status [--json]` makes one fresh `GET /v1/usage` call for
the configured key and prints its windows. First comes "Budget", the key's
total USD quota when one is set: it never resets and counts only spend made
after the quota was set; it can lag a few minutes (Sub2API key cache). Then
the 5 hours, day and week spend limits in USD, and the remaining balance. Exit
1 means the key is unauthenticated, expired or the fresh call failed (then the
last known windows are printed, marked stale). Exit 2 means the plugin is not
configured.

bb's native Usage shows the same resource under the configured provider id.
Its timer reads reuse a measurement up to 60 s old, and an unauthenticated or
expired answer for 10 minutes; a failed call keeps the last windows with
` · stale` labels. Error messages are fixed strings and never quote the key.

Settings (`bb plugin config sub2api-usage`): `label`, `baseUrl` (without
`/v1`), `providerId`, `keyCommand` (prints the key, takes no arguments, `~/`
allowed). Setting changes apply after `bb plugin reload sub2api-usage`. The
plugin never stores or prints the key.

Never print the command output or keys.
