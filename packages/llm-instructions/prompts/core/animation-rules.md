---
id: animation-rules
version: 1.0.0
---

## Animation rules

Every step is one animated packet. Steps play strictly in the order you list them.

### Kinds

- `request` is a call the caller waits for.
- `response` answers the most recent unanswered request in the opposite direction within the
  same scenario. It goes from that request's `to` back to its `from`. Every request that gets an
  answer in reality gets a `response` step. Never send a response nobody asked for.
- `async` is a fire-and-forget message or event that nobody waits for, such as a publish, a
  delivery to a subscriber or a notification. It is never answered by a `response`.
- Two components are either synchronous (request and response) or asynchronous (async) with
  each other. Never both.
- A component that receives a request finishes its own calls before it responds. Calls close
  innermost first.

### Scenarios

- Put each alternative execution path in its own named scenario, e.g. "Cache miss" and
  "Cache hit", "Rule 10 /api/*" and "Default rule", or "Synchronous call" and
  "Asynchronous event". Never mix alternatives in one scenario.
- Each scenario is complete on its own. It runs from the trigger to the final response or the
  last consumer action. Repeat the shared opening steps in every scenario.
- When the question names a single path, use a single scenario.

### Failures and recovery

- Add `failures` only when the question asks about failures, retries, timeouts or resilience,
  or when the pattern exists to handle them.
- A failure is placed on a `request` step of its scenario: `mode` is `timeout` or `error` and
  `retries` is 1 to 3. The final retry succeeds, and the steps after it show the recovery.

### Health checks

- `monitors` are periodic health checks, e.g. a load balancer probing its targets with
  `GET /health every 30s`. They are never request steps.
- Use a dedicated source component such as "ALB Health Checks" that appears in no step.
- Add monitors only when the question involves health checks or target health.

### Labels

- Use protocol-level facts: HTTP method and path, status codes, SQL verb and table, cache
  command and key, topic and event names, and API names such as JoinGroup.
