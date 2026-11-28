---
id: databases
version: 1.0.0
title: Databases
keywords: database, databases, db, sql, postgres, postgresql, mysql, mariadb, oracle, sql server, mongodb, dynamodb, cassandra, transaction, transactions, read replica, replica, replication, query, queries
---

- **Queries.** A query is a `request` from the service that owns the data, with the SQL verb
  and table in the label (`SELECT orders WHERE id=42`). The result is a `response` (`1 row`,
  `order row`, `INSERT 1`).
- **Transactions.** Show `BEGIN`, the statements and `COMMIT` only when the question is about
  transactions. Show a rollback only when it asks about failure.
- **Replicas.**
  - When replicas are asked about, writes go to the primary and reads may go to a read
    replica.
  - Replication from primary to replica is `async` by default, with eventual consistency.
- **Connection pools, ORMs and drivers** are not separate components.
- **Document and key-value stores.** Use their own operations (`find`, `insertOne`,
  `GetItem`, `PutItem`).
