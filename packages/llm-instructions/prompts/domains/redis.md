---
id: redis
version: 1.1.0
title: Redis and caching
keywords: redis, cache, caching, cached, cache-aside, write-through, memcached, elasticache, ttl, @cacheable
---

- **Cache-aside reads (the default caching pattern).** The application, not Redis, talks to
  the database.
  - App -> Redis: `GET product:101` (request).
  - **Cache hit:** Redis -> App returns the cached value (response), labelled e.g.
    `cache hit {product JSON}`. Then the app responds.
  - **Cache miss:**
    1. Redis -> App: `cache miss (nil)` (response).
    2. The app queries the database and receives the row.
    3. The app stores the serialized value with an expiry, App -> Redis:
       `SET product:101 {product JSON} EX 300` (request).
    4. Redis acknowledges, Redis -> App: `OK` (response).
    5. Only then does the app respond.
- **Complete commands.**
  - Write every Redis command with all of its arguments: the key, the value and the
    expiration where one applies (`SET key value EX seconds`, or `SETEX key seconds value`).
  - Show a serialized value as a meaningful placeholder such as `{product JSON}` or
    `{session data}`, never as a missing argument.
- **Every Redis operation is animated.** Each command is a request step, and each Redis reply is
  a response step, including the `OK` acknowledgement of a write. Keep them in the order they
  happen.
- **Two separate scenarios: "Cache miss" and "Cache hit".**
  - The cache-hit path never queries the database and never writes the cache.
  - The cache-miss path never returns a hit.
  - Repeat the shared opening steps in each scenario.
- **Database names.**
  - Do not present table or column names as facts. The question rarely names them.
  - Use a clearly illustrative name and say so, e.g. `SELECT product by id (example table products)`,
    or describe the query without a table name, e.g. `query product 101`.
- **Writes with cache-aside.**
  - The app updates the database first, then removes the stale entry with
    App -> Redis: `DEL product:101`.
  - Redis answers `(integer) 1` (response).
  - Do not describe the cache as updating the database.
- **Spring `@Cacheable`.** It performs the same GET and SET calls around the annotated method.
  The network steps stay the same.
- **Pub/Sub and Streams.** Redis Pub/Sub and Streams messages are `async`.
- **Scope.** Do not add replication, Sentinel, Cluster or eviction details unless the question
  asks.
