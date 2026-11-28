---
id: kafka
version: 1.2.0
title: Apache Kafka
keywords: kafka, topic, topics, partition, partitions, consumer group, consumer groups, producer, producers, consumer, consumers, offset, offsets, rebalance, rebalancing, msk, event streaming
---

- **Components.** Call the broker cluster "Kafka" and name the topic in the labels, e.g.
  `OrderCreated to orders`.
- **Producing.**
  - Producer -> Kafka is `async` by default.
  - When the question is about delivery guarantees or acks, use a `request`
    (`produce OrderCreated acks=all`) answered by a `response` (`ack offset 42`).
- **Consuming.**
  - Consumers pull. For an overview, delivery may be shown as Kafka -> Consumer `async`
    (`OrderCreated`).
  - When the question is about consumers, offsets or groups, use Consumer -> Kafka `request`
    (`poll orders`) and Kafka -> Consumer `response` (`records`). The consumer then processes
    the records and commits the offset (`commit offset`) as a request with a response.
- **Ordering and groups.**
  - Ordering is guaranteed only within a partition.
  - Within one consumer group, each partition is read by exactly one consumer.
  - Different consumer groups each receive every record.
- **Consumer group rebalance.**
  - Name the coordinating broker "Group Coordinator". Every rebalance message is a
    synchronous `request` from a consumer (Heartbeat, JoinGroup, SyncGroup) answered by a
    `response` from the coordinator. The coordinator never pushes messages, so no rebalance
    step is `async`.
  - The trigger is a consumer joining, leaving, or missing its session timeout.
  - Existing members learn of it from a heartbeat response (`REBALANCE_IN_PROGRESS`).
  - Every member sends `JoinGroup`. The coordinator answers each one, and the leader's
    response carries the member list.
  - The group leader is one of the existing members (usually the first to join), not a separate
    component. It computes the partition assignment and sends it in its `SyncGroup`. Every
    other member also sends `SyncGroup`, and the coordinator answers each member once with its
    assigned partitions.
  - Each member sends one `JoinGroup` and one `SyncGroup` per rebalance.
  - Consumers then resume with a Fetch `request` from the last committed offset, answered by a
    `response` with records.
- **Metadata.** Use KRaft. Do not add ZooKeeper unless the question names it.
