---
"@santi020k/edge-r2": minor
---

`deleteOwnerObjects` deletes every object one owner has across namespaces, in bounded batches, for account deletion. It validates the owner and namespaces so a crafted owner ID can never widen the prefix to other owners.
