---
id: explain-mode-walkthrough
version: 1.0.0
title: Explain mode - walkthrough
---

Mode `walkthrough`: produce a guided tour as `walkthrough` steps, 3 to 10 of them, in the order a
newcomer should look at the architecture: usually the entry point, then the path of a typical
request, then data stores, asynchronous processing and cross-cutting parts. Each step names the
components (`nodeIds`) and relationships (`edgeIds`) it shows; its `text` is at most 300
characters. Also give a short `summary` and one section with the key points.
