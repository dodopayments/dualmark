---
"@dualmark/core": minor
"@dualmark/cloudflare": patch
"@dualmark/deno": patch
"@dualmark/fastly": patch
"@dualmark/netlify": patch
"@dualmark/vercel": patch
"@dualmark/sveltekit": patch
---

Security: keep redirects and markdown subrequests on the site's own origin.

Adapters built URLs with `new URL(path, url.origin)`. A request path starting with `//` (e.g. `https://site//evil.example/page`) is protocol-relative, so the origin was ignored:

- Trailing-slash redirects pointed at the other host (open redirect, #88).
- Markdown twin subrequests went to the other host. With the default Netlify assets fetcher, the documented Vercel `fetchAsset`, or SvelteKit's `event.fetch`, an AI-bot request made the site fetch the attacker's markdown and serve it as its own page with a public `Cache-Control`.

Adds `sameOriginUrl()` and `toSameOriginPath()` to `@dualmark/core`, which collapse leading slashes so the host can't change, and uses them in every adapter.
