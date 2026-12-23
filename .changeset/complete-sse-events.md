---
"@durable-streams/client": patch
---

Treat CRLF split across reads as a single line ending and discard incomplete SSE events on disconnect so reconnects do not duplicate text or advance the offset early.
