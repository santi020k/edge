---
"@santi020k/edge-core": minor
---

Add readJsonBody and readBodyBytes for size-capped JSON and webhook bodies with Standard Schema validation and one 400/413/415 error shape, blockCrossOriginWrites to refuse cross-site writes (CSRF), createSignedToken and verifySignedToken for purpose-bound expiring tokens, createScheduledHandler to route cron triggers to named jobs, and acquireLease and withLease with LEASE_MIGRATION_SQL so a job never overlaps with itself. Add LEASE_MIGRATION_SQL to a D1 migration before using leases.
