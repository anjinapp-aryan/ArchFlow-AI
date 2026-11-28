---
id: microservices
version: 1.1.0
title: Microservices communication
keywords: microservice, microservices, service-to-service, synchronous, asynchronous, sync, async, rest api, restful, grpc, saga, outbox, event-driven, choreography, orchestration, circuit breaker, service mesh
---

- **Synchronous communication (REST or gRPC).**
  - The caller sends a `request` and blocks until the callee's `response`.
  - Failures propagate to the caller. Resilience means timeouts, retries with backoff and
    circuit breakers. Model a retried call with `failures`.
- **Asynchronous communication.**
  - The producer publishes an event to a broker (`async`) and continues without waiting.
  - Each consumer receives the event (`async`) and processes it independently and later,
    with its own database.
  - The original caller's response does not wait for consumers.
- **Comparison questions** get one scenario per style ("Synchronous call", "Asynchronous
  event") that reuse the same services. Use a concrete example domain, e.g. an Order Service
  calling a Payment Service and publishing OrderPlaced to a Message Broker for a Shipping
  Service and a Notification Service.
- **Data ownership.** Each service owns its database. Services never read another service's
  database.
- **Gateway.** An API Gateway, when named, sits between the client and the services and
  forwards requests.
