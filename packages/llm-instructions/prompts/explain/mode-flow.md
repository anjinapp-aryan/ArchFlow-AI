---
id: explain-mode-flow
version: 1.0.0
title: Explain mode - flow
---

Mode `flow`: describe how a request or message flows through the architecture, starting at the
focus component when one is given, otherwise at an entry point (a client, gateway or load
balancer that nobody calls). Follow the relationships in order; one point per hop, citing the
relationship id and both component ids. Mark asynchronous hops as such.
