## What you get

- A coordinator thread per project. You talk to it; it splits the work into child threads, briefs each one with a goal, acceptance criteria and limits, and comes back to you only for decisions that are yours.
- A Projects page and a Tasks board that show every child thread, what it is doing, what it delivered and what waits for you.
- Typed results. A child thread records an outcome (done, partly done or blocked, with its evidence), and the coordinator decides what happens next: accept, rework, resolve or ask you.
- A project brain: plain files per project (`goal.md`, `instructions.md`, a memory index) that every thread reads first, so new threads start with the project's rules and decisions.
- Model routing per role through the Models plugin: the coordinator picks a model card for each child thread from one catalog.
- Two themes, WProjects and WProjects · Rubik.

## How it works

Turn it on for a project with `bb wprojects enable <project-id>`. The coordinator thread uses agent tools such as `wprojects_spawn`, `wprojects_send` and `wprojects_outcome`; skills shipped with the plugin teach coordinators, directions and leaf threads the workflow. Results of child threads arrive in the coordinator as ordinary messages.

## Requirements

- The Models plugin from the same repository. WProjects refuses to start child threads without its catalog.
- Any bb provider that can run agent tools. Model cards name providers and models you already have; WProjects adds no paid service.
- Optional: Plane task tracking. A project whose `instructions.md` names a `Plane project:` turns on the `plane-coordination` skill; it needs a Plane MCP server named `plane` and makes no Plane writes without it.

This plugin is experimental. Its behaviour and stored data can change between versions.
