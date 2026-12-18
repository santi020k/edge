---
"@santi020k/edge-billing": minor
---

The entitlement ledger keeps one state per source (a subscription, purchase token or `originalTransactionId`) in the new `edge_billing_entitlement_sources` table, and a subject has a product while any source grants it. A late event for a replaced Play token, an old subscription or an App Store bundle change no longer removes access another source provides, and at an equal event time an access-ending state wins. New `forgetWebhookEvent` lets a failed handler hand the event back to the provider's retry. The 0.3.0 table `edge_billing_entitlements` is no longer read; the README has a one-line copy statement. The App Store recipe now requires the environment and the user's `appAccountToken`.
