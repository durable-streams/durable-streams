---
"@durable-streams/server": patch
---

Keep file-backed append handles alive through their durability sync, even if concurrent writes to other streams evict them from the cache. Wait for retired handles before closing or deleting their files.
