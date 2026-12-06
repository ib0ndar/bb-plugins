---
name: "model-routing"
description: "Use before starting any child thread or helper agent on a model (wprojects_spawn, bb thread spawn, a subagent), in every project: pick the card from the Models catalog, its effort, the slice size and the review points."
---

# Model routing

Applies to every thread that hands work to another model. The project's § Routing (Profile and Overrides) wins over this skill.

- **Cards** (which model does what) live only in Models: `models_catalog` (pack `routing`) or `bb models list`. Read a card in full with `bb models show <card>`. Its **Use for / Avoid / Effort** lines win over any summary here.
- **Profile** (how much this project matters): the project's § Routing: importance, budget pressure, deadline/Fast, quality bar, kind of work, owner's notes.
- **Method**: below.

## Method

1. **Read the task for its risk**: how unclear it is, what a miss costs, how much context it needs.
2. **Pick the card whose Use for fits; first match wins.**
   1. Reaching the owner in Telegram, personal actions, his chats or agreements → the owner's personal-assistant card, when the catalog has one.
   2. Only mechanics (swap text, recolour, rename, mass search, skim into a list), or agreed work from a brief with a done check (command and expected result) → `deepseek`. No brief yet: the parent writes it first, on `opus`.
   3. Reading a lot into an exact report, checking claims against sources → `sonnet`.
   4. Opus failed twice on the same task, or a whole artifact where taste decides → `fable`; tell the owner.
   5. Everything else (unclear tasks, design, plans and briefs, hard debugging) → `opus`, the coordinator.
3. **Pick effort** inside the card's range per its Effort line. Every spawn names the card id, effort and reason.
4. **Size the slice to the executor.** Strong card → the whole task, one owner. Bounded card → narrow pieces from the spec, each with its checks. Every handoff loses context: do not over-slice.
5. **Place checks where the risk pays.** Judge risk by difficulty and criticality, not size.
   - Mechanical work: tests or a diff check, no review agent.
   - Important or risky change (security, data, money, contracts, release): one independent review on `opus` at high, a fresh thread, never the author.
   - A large or expensive-to-reverse architecture change: its plan or final SHA also goes to `astra`.
   - A `deepseek` builder whose done check fails twice: switch the same thread to `opus` (`bb thread tell <id> --model <opus model>`) instead of a third try or a new thread.
   - At most two review rounds per change. After a second HOLD, change the approach or take it to the owner. A blocking finding needs a reproduction.
6. **Fast**: only on a card whose model lists the `fast` tier (Codex cards) and only while the Profile allows it.
7. **Spawn by card id**: `wprojects_spawn` with `profile: <card>`, or `models_resolve` for bb's native spawn flags. Never use role ids (`builder`, `reviewer`, …). If the card is missing from the project's pack, ask the owner.
8. **Quota short**: say which subscription and step down per the Profile; going below the quality bar is the owner's call. Working solo is fine; when a helper was the obvious choice, say in one line why not.
