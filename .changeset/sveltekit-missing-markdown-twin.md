---
"@dualmark/sveltekit": patch
---

Fall back to the canonical HTML page when the requested Markdown twin returns 404 and HTML is acceptable. Preserve other Markdown errors and avoid advertising the missing twin in the fallback response.
