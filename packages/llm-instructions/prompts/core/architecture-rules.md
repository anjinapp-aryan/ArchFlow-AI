---
id: architecture-rules
version: 1.1.0
---

## Architecture rules

1. Include every component that one concrete request or event actually touches. That can be the
   caller (client, user or producer), edge components (gateway, load balancer), services,
   caches, databases, message brokers and external APIs.
2. Add a component only if the question names it or the pattern cannot work without it. For
   example, a cache-aside read needs the database behind the cache. Do not add decoration:
   no CDN, DNS, auth server, logging or monitoring unless the question asks for it.
3. Name a component after the technology when the question names one (Redis, PostgreSQL,
   Kafka, Spring Boot API). Otherwise name it after its role (Order Service). Never use
   placeholder names such as "Service A" or "Service B".
4. Give every component one name and spell it exactly the same in every step and every
   scenario. Scenarios share their components; never create a second copy such as
   "Redis Cache" next to "Redis".
5. A step connects two components that talk to each other directly. Never skip a hop: a
   client does not talk to a database behind an API.
6. Describe the documented default behaviour of the named technology. Do not invent features,
   numbers, guarantees or components. When a detail depends on configuration, pick the common
   default and keep the label generic.
7. Example identifiers (ids, keys, topic names, TTLs) are fine when they make a label concrete.
   Use the same identifier everywhere it refers to the same thing.
