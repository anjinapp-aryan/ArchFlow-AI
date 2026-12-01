---
tags: [skill-creator]
max_turns: 30
timeout_seconds: 900
allowed_tools: [Read, Glob, Grep, Skill, Write, Edit, Bash, AskUserQuestion]
---

B2 Implementation Authorization: PlantUML C4 and AWS sprites

Scope:
- PlantUML importer: recognise `!include <awslib/...>` and C4 `$sprite` references and map them to node kinds AND draw the real sprite icon, by bundling the full awslib14 + C4 sprite set (about 40 KB gzip of icon data) into packages/diagram-importers.
- The importer gzip budget stays exactly 64,000 (packages/diagram-importers/test/browser.browser.test.ts). Do not raise it.
- Report: docs/audits/PHASE1_BATCH2_B2_IMPLEMENTATION.md

You may NOT: add new npm dependencies, raise the bundle budget, commit, push or deploy.

STOP after the report and wait for my approval.
