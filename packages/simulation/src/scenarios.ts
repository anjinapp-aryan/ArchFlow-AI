/**
 * Built-in learning scenarios. A scenario is data: an architecture in the Describe syntax plus a
 * simulation configuration. Nothing here is an animation: every one runs through the kernel.
 */
import type { SimulationConfigInput } from "./model.ts";

type Config = Omit<SimulationConfigInput, "schema" | "id" | "name">;

export interface LibraryScenario {
  id: string;
  name: string;
  /** Library section. */
  group: "Basics" | "Failures" | "Resilience" | "Queues" | "Cache" | "Replication";
  objective: string;
  requirements: string;
  /** Description-syntax architecture the scenario runs on. */
  architecture: string;
  /** `links` are keyed "from>to" with component ids; `resolveScenarioConfig` maps them. */
  config: Config;
  initial: string;
  expected: string;
  transitions: string;
  metrics: string[];
  explanation: string;
  /** Scenario to compare with (the healthy or unmitigated run). */
  compareWith?: string;
}

const SHOP =
  "User -> API : request\nAPI -> Order Service : create\nOrder Service -> Orders DB : query";
const CHECKOUT =
  "User -> API Gateway\nAPI Gateway -> Checkout Service\nCheckout Service -> Payment Service\nCheckout Service -> Inventory Service\nPayment Service -> Payment DB";
const PAY = "User -> Checkout Service\nCheckout Service -> Payment Service";
const QUEUE = "User -> Order Service\nOrder Service -> Order Queue\nOrder Queue -> Worker";
const CACHE =
  "User -> Product Service\nProduct Service -> Redis Cache\nProduct Service -> Product DB";
const REPLICA =
  "User -> Profile Service\nProfile Service -> Primary DB : write\nProfile Service -> Read Replica : read\nPrimary DB -> Read Replica : replicate";

const queueBase: Config = {
  seed: 7,
  durationMs: 30_000,
  traffic: { ratePerSec: 10, writeRatio: 1 },
  components: {
    "order-queue": { queue: { capacity: 50 } },
    worker: { serviceMs: 60, concurrency: 1 },
  },
};

const cacheBase: Config = {
  seed: 11,
  durationMs: 15_000,
  traffic: { ratePerSec: 80, keys: 4, hotKeyShare: 0.8 },
  components: {
    "redis-cache": { cache: { ttlMs: 4000, prewarm: true } },
    "product-db": { serviceMs: 300, concurrency: 5, waitLimit: 500 },
  },
};

export const SCENARIOS: LibraryScenario[] = [
  {
    id: "healthy",
    name: "Healthy request flow",
    group: "Basics",
    objective: "Follow a request through every tier and back.",
    requirements: "A client, services and a database called synchronously.",
    architecture: SHOP,
    config: { seed: 1, durationMs: 10_000, traffic: { ratePerSec: 2 } },
    initial: "All components healthy; 2 requests per second.",
    expected: "Every request succeeds with similar latency.",
    transitions: "None.",
    metrics: ["Success rate", "P50 and P95 latency", "Throughput"],
    explanation:
      "End-to-end latency is the sum of each tier's processing time and every network hop, because each caller waits for the call below it.",
  },
  {
    id: "high-traffic",
    name: "High traffic",
    group: "Basics",
    objective: "See where capacity runs out when load rises.",
    requirements: "A tier with limited concurrency.",
    architecture: SHOP,
    config: {
      seed: 2,
      durationMs: 15_000,
      traffic: { ratePerSec: 60, arrival: "poisson" },
      components: { "orders-db": { serviceMs: 40, concurrency: 2, waitLimit: 20 } },
    },
    initial: "60 requests per second; the database serves 2 queries at once (about 50 per second).",
    expected: "The database saturates, queries wait and some are rejected.",
    transitions: "Orders DB: healthy to saturated.",
    metrics: ["P95 latency", "Rejected calls", "Success rate"],
    explanation:
      "Arrivals exceed what the database can serve, so work waits. Once the waiting line is full, further calls are rejected immediately.",
    compareWith: "healthy",
  },
  {
    id: "traffic-spike",
    name: "Traffic spike",
    group: "Basics",
    objective: "Watch a system absorb a burst and recover.",
    requirements: "A tier with limited concurrency.",
    architecture: SHOP,
    config: {
      seed: 3,
      durationMs: 20_000,
      traffic: {
        pattern: "spike",
        ratePerSec: 10,
        spike: { atMs: 5000, durationMs: 4000, multiplier: 8 },
      },
      components: { "orders-db": { serviceMs: 40, concurrency: 2, waitLimit: 100 } },
    },
    initial: "10 requests per second, 80 between seconds 5 and 9.",
    expected: "Latency climbs during the spike and falls once the backlog drains.",
    transitions: "Orders DB: healthy, saturated, healthy.",
    metrics: ["P95 latency over time", "Throughput"],
    explanation:
      "The waiting line is a buffer: it turns a short overload into extra latency instead of errors, as long as it does not fill up.",
  },
  {
    id: "slow-downstream",
    name: "Slow downstream service",
    group: "Failures",
    objective: "See latency travel upstream.",
    requirements: "A synchronous chain of at least three components.",
    architecture: CHECKOUT,
    config: {
      seed: 4,
      durationMs: 20_000,
      traffic: { ratePerSec: 8 },
      failures: [
        {
          id: "slow-pay",
          target: "payment-service",
          type: "latency",
          startMs: 5000,
          durationMs: 8000,
          intensity: 800,
        },
      ],
    },
    initial: "Healthy; Payment Service gains 800 ms from second 5 to 13.",
    expected: "Every caller above Payment Service becomes slower by the same amount.",
    transitions: "Payment Service: healthy, degraded, healthy.",
    metrics: ["P95 latency", "Latency per component"],
    explanation:
      "A synchronous caller cannot answer before its callee does, so added latency is paid by every tier above it.",
  },
  {
    id: "database-outage",
    name: "Database outage",
    group: "Failures",
    objective: "See which services depend on a database and what happens when it is gone.",
    requirements: "Services calling a database.",
    architecture: SHOP,
    config: {
      seed: 5,
      durationMs: 20_000,
      traffic: { ratePerSec: 8 },
      failures: [
        {
          id: "db-down",
          target: "orders-db",
          type: "unavailable",
          startMs: 5000,
          durationMs: 7000,
          recovery: { mode: "gradual", rampMs: 3000 },
        },
      ],
    },
    initial: "Healthy; Orders DB is down from second 5 to 12, then recovers over 3 seconds.",
    expected: "Requests fail while it is down; failures fade out during recovery.",
    transitions:
      "Orders DB: healthy, unavailable, recovering, healthy. Order Service and API: degraded.",
    metrics: ["Failed requests", "Availability", "Recovery time"],
    explanation:
      "Only components on the path to the database are affected, because only their work needs its answer.",
    compareWith: "healthy",
  },
  {
    id: "cascading-failure",
    name: "Cascading service failure",
    group: "Failures",
    objective: "See one slow dependency exhaust the capacity above it.",
    requirements: "A caller with limited concurrency waiting on a slow dependency.",
    architecture: CHECKOUT,
    config: {
      seed: 6,
      durationMs: 25_000,
      traffic: { ratePerSec: 15 },
      components: { "checkout-service": { concurrency: 8, waitLimit: 10 } },
      failures: [
        {
          id: "pay-hang",
          target: "payment-db",
          type: "latency",
          startMs: 5000,
          durationMs: 10_000,
          intensity: 3000,
        },
      ],
    },
    initial: "Payment DB gains 3 s from second 5; Checkout Service has 8 workers.",
    expected:
      "Checkout workers all wait on payments, the service saturates and rejects new requests, including their inventory work.",
    transitions: "Payment DB: degraded. Checkout Service: saturated.",
    metrics: ["Rejected calls", "Success rate", "Component states"],
    explanation:
      "A worker waiting for a slow answer cannot serve anything else. The failure spreads upwards through capacity, not through the connector itself.",
  },
  {
    id: "retry-backoff",
    name: "Retry and exponential backoff",
    group: "Resilience",
    objective: "Use retries with backoff to ride out intermittent errors.",
    requirements: "A call that sometimes fails.",
    architecture: PAY,
    config: {
      seed: 8,
      durationMs: 15_000,
      traffic: { ratePerSec: 5 },
      resilience: {},
      links: {
        "checkout-service>payment-service": {
          retry: {
            maxAttempts: 4,
            backoff: "exponential",
            baseMs: 100,
            jitter: "equal",
            retryOn: ["error", "timeout", "unavailable"],
          },
        },
      },
      failures: [
        {
          id: "flaky",
          target: "payment-service",
          type: "intermittent",
          startMs: 0,
          probability: 0.4,
        },
      ],
    },
    initial: "Payment Service fails 40% of calls; up to 4 attempts, 100 ms doubling backoff.",
    expected: "Most requests succeed after retries; a few exhaust all attempts.",
    transitions: "Payment Service: degraded.",
    metrics: ["Retries", "Retry exhaustion", "Success rate"],
    explanation:
      "If failures are independent, the chance that all four attempts fail is 0.4 to the fourth power, about 3%. The price is extra load and latency.",
  },
  {
    id: "circuit-breaker",
    name: "Circuit breaker activation",
    group: "Resilience",
    objective: "Stop calling a failing dependency, then probe for recovery.",
    requirements: "A call to a dependency that fails for a while.",
    architecture: PAY,
    config: {
      seed: 9,
      durationMs: 30_000,
      traffic: { ratePerSec: 8 },
      links: {
        "checkout-service>payment-service": {
          timeoutMs: 1000,
          circuitBreaker: {
            failureRate: 0.5,
            minimumCalls: 5,
            windowMs: 2000,
            openMs: 4000,
            halfOpenTrials: 2,
          },
        },
      },
      failures: [
        {
          id: "pay-down",
          target: "payment-service",
          type: "unavailable",
          startMs: 5000,
          durationMs: 11_000,
        },
      ],
    },
    initial: "Payment Service is down from second 5 to 16.",
    expected:
      "The breaker opens, calls fail fast, trial calls reopen it while payments are down, and it closes after recovery.",
    transitions: "closed, open, half open, open, half open, closed.",
    metrics: ["Circuit transitions", "Short-circuited calls", "Failed latency"],
    explanation:
      "An open breaker answers immediately without calling, sparing both sides. A half-open breaker risks a few trial calls to learn whether the dependency is back.",
  },
  {
    id: "timeout-propagation",
    name: "Timeout propagation",
    group: "Resilience",
    objective: "Understand what a timeout does and does not cancel.",
    requirements: "A chain with timeouts at two levels.",
    architecture: CHECKOUT,
    config: {
      seed: 10,
      durationMs: 20_000,
      traffic: { ratePerSec: 5 },
      links: {
        "checkout-service>payment-service": { timeoutMs: 600 },
        "api-gateway>checkout-service": { timeoutMs: 1500 },
      },
      failures: [
        {
          id: "slow-pay-db",
          target: "payment-db",
          type: "latency",
          startMs: 5000,
          durationMs: 8000,
          intensity: 1200,
        },
      ],
    },
    initial: "Payment DB gains 1.2 s; Checkout waits at most 600 ms for payments.",
    expected: "Checkout times out and fails; the payment work finishes late and is ignored.",
    transitions: "Payment DB: degraded. Checkout Service: degraded.",
    metrics: ["Timeouts", "Late replies", "Failed requests"],
    explanation:
      "A timeout ends the caller's wait. It does not stop the callee, which keeps using capacity to produce an answer nobody reads.",
  },
  {
    id: "slow-consumer",
    name: "Slow queue consumer",
    group: "Queues",
    objective: "See lag grow when messages arrive faster than they are processed.",
    requirements: "A producer, a queue and a consumer.",
    architecture: QUEUE,
    config: {
      ...queueBase,
      components: {
        "order-queue": { queue: { capacity: 500 } },
        worker: { serviceMs: 140, concurrency: 1 },
      },
    },
    initial: "10 messages per second; the worker handles about 7.",
    expected: "Producers succeed while queue depth and lag grow steadily.",
    transitions: "None: the symptom is queue depth and lag, not a component state.",
    metrics: ["Queue depth", "Consumer lag", "Consumer throughput"],
    explanation:
      "A queue decouples the producer from the consumer, so the producer does not notice. The cost appears as lag.",
    compareWith: "queue-healthy",
  },
  {
    id: "queue-healthy",
    name: "Healthy queue",
    group: "Queues",
    objective: "See a consumer keeping up with its queue.",
    requirements: "A producer, a queue and a consumer.",
    architecture: QUEUE,
    config: queueBase,
    initial: "10 messages per second; the worker handles about 16.",
    expected: "Depth stays near zero and lag is tiny.",
    transitions: "None.",
    metrics: ["Queue depth", "Consumer lag"],
    explanation: "While consumers are faster than producers, a queue stays almost empty.",
  },
  {
    id: "queue-saturation",
    name: "Queue saturation and backpressure",
    group: "Queues",
    objective: "Fill a queue and see what its overflow policy does to producers.",
    requirements: "A producer, a bounded queue and a consumer.",
    architecture: QUEUE,
    config: {
      ...queueBase,
      traffic: { ratePerSec: 20, writeRatio: 1 },
      components: {
        "order-queue": { queue: { capacity: 40, overflow: "reject" } },
        worker: { serviceMs: 200, concurrency: 1 },
      },
    },
    initial: "20 messages per second into a 40-message queue; the worker handles about 5.",
    expected: "Backpressure is signalled at 32 messages, then new messages are rejected.",
    transitions: "Order Queue: healthy, saturated, queue full.",
    metrics: ["Queue depth", "Rejected messages", "Backpressure events"],
    explanation:
      "A bounded queue cannot absorb a permanent overload. Rejecting tells producers to slow down; try the other overflow policies to see what they trade.",
    compareWith: "queue-healthy",
  },
  {
    id: "consumer-outage",
    name: "Consumer outage and recovery",
    group: "Queues",
    objective: "See a queue hold work while its consumer is down, then drain.",
    requirements: "A producer, a queue and a consumer.",
    architecture: QUEUE,
    config: {
      ...queueBase,
      components: {
        "order-queue": { queue: { capacity: 200 } },
        worker: { serviceMs: 40, concurrency: 1 },
      },
      failures: [
        {
          id: "worker-down",
          target: "worker",
          type: "unavailable",
          startMs: 5000,
          durationMs: 8000,
        },
      ],
    },
    initial: "The worker is down from second 5 to 13.",
    expected: "Depth rises to about 80, then falls as the restarted worker catches up.",
    transitions: "Worker: healthy, unavailable, healthy.",
    metrics: ["Queue depth", "Consumer lag", "Dead-lettered messages"],
    explanation:
      "Nothing is lost while the consumer is away, as long as the queue has room. Recovery needs spare consumer capacity to drain the backlog.",
    compareWith: "queue-healthy",
  },
  {
    id: "cache-hit-miss",
    name: "Cache hits and misses",
    group: "Cache",
    objective: "See a cache-aside read: hit, or miss then database then fill.",
    requirements: "A service with both a cache and a database.",
    architecture: CACHE,
    config: {
      seed: 12,
      durationMs: 15_000,
      traffic: { ratePerSec: 10, keys: 30, writeRatio: 0.05 },
      components: { "redis-cache": { cache: { ttlMs: 8000 } } },
    },
    initial: "Empty cache, 30 keys, 8 s TTL, 5% writes that invalidate.",
    expected: "Mostly misses at first, then a rising hit ratio.",
    transitions: "None.",
    metrics: ["Hit ratio", "Backend calls"],
    explanation:
      "Each key costs one database read per TTL period or invalidation; everything else is served by the cache.",
  },
  {
    id: "cache-stampede",
    name: "Cache stampede",
    group: "Cache",
    objective: "See what happens when a popular key expires under load.",
    requirements: "A hot key, a cache and a slow database.",
    architecture: CACHE,
    config: cacheBase,
    initial:
      "80 reads per second, 80% for one key; entries expire after 4 s; the database takes 300 ms.",
    expected: "At each expiry many requests miss at once and all hit the database.",
    transitions: "Product DB: saturated at each expiry.",
    metrics: ["Stampede events", "Backend calls", "P99 latency"],
    explanation:
      "Until the first fetch finishes, every other request also finds the key missing and fetches it too.",
  },
  {
    id: "stampede-mitigation",
    name: "Cache stampede mitigation",
    group: "Cache",
    objective: "Let only one request refill an expired key.",
    requirements: "The cache stampede scenario.",
    architecture: CACHE,
    config: {
      ...cacheBase,
      components: {
        "redis-cache": { cache: { ttlMs: 4000, prewarm: true, mitigation: "coalesce" } },
        "product-db": { serviceMs: 300, concurrency: 5, waitLimit: 500 },
      },
    },
    initial: "The same load with request coalescing (single flight).",
    expected: "One database read per expired key; other requests wait for it.",
    transitions: "Product DB stays healthy.",
    metrics: ["Backend calls", "Coalesced lookups", "P99 latency"],
    explanation:
      "Coalescing makes later misses wait for the fetch already in progress. Try stale-while-revalidate to serve the old value instead of waiting.",
    compareWith: "cache-stampede",
  },
  {
    id: "replica-lag",
    name: "Database replica lag",
    group: "Replication",
    objective: "See stale reads when a replica falls behind its primary.",
    requirements: "A primary database and a read replica.",
    architecture: REPLICA,
    config: {
      seed: 13,
      durationMs: 25_000,
      traffic: { ratePerSec: 20, writeRatio: 0.3, keys: 5 },
      components: { "read-replica": { replica: { lagMs: 50, staleAfterMs: 500 } } },
      failures: [
        {
          id: "lag",
          target: "read-replica",
          type: "replica_lag",
          startMs: 6000,
          durationMs: 8000,
          intensity: 3000,
        },
      ],
    },
    initial: "50 ms replication delay; 3 s extra from second 6 to 14.",
    expected: "Reads soon after a write return old data while lag is high.",
    transitions: "Read Replica: healthy, stale replica, healthy.",
    metrics: ["Stale reads", "Replication lag"],
    explanation:
      "The replica only shows writes it has applied. A read that arrives before its write has replicated breaks read-after-write consistency.",
  },
  {
    id: "replica-recovery",
    name: "Replica outage and catch-up",
    group: "Replication",
    objective: "See reads move to the primary and the replica catch up afterwards.",
    requirements: "A primary database and a read replica.",
    architecture: REPLICA,
    config: {
      seed: 14,
      durationMs: 25_000,
      traffic: { ratePerSec: 20, writeRatio: 0.3, keys: 5 },
      components: { "read-replica": { replica: { lagMs: 100, staleAfterMs: 500 } } },
      failures: [
        {
          id: "replica-down",
          target: "read-replica",
          type: "unavailable",
          startMs: 6000,
          durationMs: 7000,
        },
      ],
    },
    initial: "The replica is down from second 6 to 13.",
    expected: "Reads are served by the primary; the replica applies the missed writes on return.",
    transitions: "Read Replica: unavailable, then healthy.",
    metrics: ["Replica reads", "Replication lag", "Success rate"],
    explanation:
      "Writes made during the outage are applied after the replica returns. Routing reads to the primary keeps them correct at the cost of primary load.",
  },
];

export const scenarioById = (id: string): LibraryScenario | undefined =>
  SCENARIOS.find((s) => s.id === id);

/**
 * The scenario's configuration for a concrete diagram: connector settings written as "from>to"
 * are turned into the diagram's connector ids.
 */
export function resolveScenarioConfig(
  scenario: LibraryScenario,
  edges: readonly { id: string; from: string; to: string }[],
): SimulationConfigInput {
  const links = Object.fromEntries(
    Object.entries(scenario.config.links ?? {}).map(([pair, policy]) => {
      const [from, to] = pair.split(">");
      return [edges.find((e) => e.from === from && e.to === to)?.id ?? pair, policy];
    }),
  );
  return structuredClone({
    ...scenario.config,
    schema: "archflow.simulation/1",
    id: scenario.id,
    name: scenario.name,
    ...(scenario.config.links ? { links } : {}),
  });
}
