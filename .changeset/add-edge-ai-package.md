---
"@santi020k/edge": minor
---

Add @santi020k/edge/ai for Workers AI: translateText (M2M100, resolves null instead of throwing), generateText (chat models with instructions kept apart from data), checkContent (yes/no content checks that answer unknown on failure), redactContactDetails and truncateGraphemes, and createAiCache with aiCacheKey and AI_CACHE_MIGRATION_SQL to reuse model output from D1 until the model, prompt, or input changes.
