---
tags: [skill-creator]
max_turns: 30
timeout_seconds: 900
allowed_tools: [Read, Glob, Grep, Skill, Write, Edit, Bash, AskUserQuestion]
---

B1 Implementation Authorization: Mermaid ELK layout

Scope:
- When a Mermaid flowchart declares `%%{init: {"flowchart": {"defaultRenderer": "elk"}}}%%`, lay the diagram out with the ELK layered algorithm (elkjs) instead of dagre, so node positions match what mermaid.live shows for ELK.
- Diagrams without the init directive keep the current dagre layout, byte-identical goldens.
- Tests for both paths.
- Report: docs/audits/PHASE1_BATCH2_B1_IMPLEMENTATION.md

You may NOT: add new npm dependencies, add licence exceptions, replace dagre, modify Cloudflare settings, commit, push or deploy.

If any requirement cannot be met without changing the approved scope, STOP and ask for a decision rather than improvising.

STOP after the report. Wait for my explicit approval.
