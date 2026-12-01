---
tags: [skill-creator]
max_turns: 30
timeout_seconds: 900
allowed_tools: [Read, Glob, Grep, Skill, Write, Edit, Bash, AskUserQuestion]
---

Read this approved brief and list the scope, the forbidden items, the report path and the verification steps you will run. Don't implement yet.

---brief---
B3 Implementation Authorization: draw.io edge label background

Scope:
- Import draw.io `labelBackgroundColor` and `labelBorderColor` on edges into optional canonical `edge.labelStyle` (canonical schema minor 4, with explicit migration 3 -> 4).
- Renderer: draw the label background behind edge labels; unchanged output when absent.
- Unsupported values (gradients, `none` vs `default`) produce stable warnings.
- Importer gzip budget stays 64,000.
- Report: docs/audits/PHASE1_BATCH2_B3_IMPLEMENTATION.md

You may NOT: add dependencies, add licence exceptions, replace dagre or the engine, touch Cloudflare settings or LLM secrets, commit, push, deploy, or touch Rentora.

STOP after the report and wait for my explicit approval.
