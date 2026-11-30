import {
  detectAIBot,
  estimateTokens,
  negotiateFormat,
  shouldServeMarkdown,
  toMarkdownPath,
  sameOriginUrl,
} from "@dualmark/core";
import type {
  AEOFastlyFetchEventHandler,
  AEOFastlyRequestHandler,
  AIRequestInfo,
  CreateAEOFastlyOptions,
  MissInfo,
} from "./types.js";

const DEFAULT_SKIP_PREFIXES = ["/admin", "/api/", "/_"];
const DEFAULT_ASSET_EXTENSIONS = [
  ".js",
  ".css",
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".svg",
  ".gif",
  ".ico",
  ".woff",
  ".woff2",
  ".xml",
  ".json",
  ".txt",
  ".pdf",
];

const DEFAULT_CACHE_CONTROL = "public, max-age=3600";

function shouldSkip(
  pathname: string,
  prefixes: ReadonlyArray<string>,
  extensions: ReadonlyArray<string>,
): boolean {
  if (extensions.some((ext) => pathname.endsWith(ext))) return true;
  return prefixes.some((p) => {
    if (pathname === p) return true;
    if (p.endsWith("/")) return pathname.startsWith(p);
    return pathname.startsWith(p + "/");
  });
}

function normalizePath(pathname: string): string {
  return pathname.replace(/\/$/, "") || "/";
}

function buildMarkdownHeaders(
  tokens: number,
  cacheControl: string,
  redirectFrom?: string,
  redirectTo?: string,
): Headers {
  const headers = new Headers({
    "Content-Type": "text/markdown; charset=utf-8",
    "X-Content-Type-Options": "nosniff",
    "X-Robots-Tag": "noindex",
    "X-Markdown-Tokens": String(tokens),
    "X-AEO-Version": "1.0",
    "Cache-Control": cacheControl,
    Vary: "Accept",
  });
  if (redirectFrom) headers.set("X-Redirect-From", redirectFrom);
  if (redirectTo) headers.set("X-Redirect-To", redirectTo);
  return headers;
}

function scheduleHook<T>(
  waitUntil: ((promise: Promise<any>) => void) | undefined,
  hook: ((arg: T) => void | Promise<void>) | undefined,
  arg: T,
): void {
  if (!hook) return;
  const logError = (err: unknown) => {
    console.error("[@dualmark/fastly] hook error:", err);
  };
  
  if (waitUntil) {
    waitUntil(Promise.resolve().then(() => hook(arg)).catch(logError));
  } else {
    Promise.resolve().then(() => hook(arg)).catch(logError);
  }
}

export function createAEORequestHandler(options: CreateAEOFastlyOptions): AEOFastlyRequestHandler {
  const backend = options.backend;
  const markdownBackend = options.markdownBackend ?? options.backend;
  
  const skipPrefixes = options.skip?.prefixes ?? DEFAULT_SKIP_PREFIXES;
  const skipExtensions = options.skip?.extensions ?? DEFAULT_ASSET_EXTENSIONS;
  const internalRedirects = options.redirects?.internal ?? {};
  const externalRedirects = options.redirects?.external ?? {};
  const trailingSlash = options.trailingSlash ?? "never";
  const cacheControl = options.headers?.cacheControl ?? DEFAULT_CACHE_CONTROL;
  const enableLinkHeader = options.enableLinkHeader !== false;
  const tokenizer = options.tokenizer;

  const onAIRequest = options.hooks?.onAIRequest;
  const onMiss = options.hooks?.onMiss;

  return async function handler(request: Request, waitUntil?: (promise: Promise<any>) => void): Promise<Response> {
    const url = new URL(request.url);
    const pathname = url.pathname;
    const isSafeMethod = request.method === "GET" || request.method === "HEAD";

    if (
      isSafeMethod &&
      trailingSlash === "never" &&
      pathname !== "/" &&
      pathname.endsWith("/") &&
      !shouldSkip(pathname, skipPrefixes, skipExtensions)
    ) {
      const clean = pathname.replace(/\/+$/, "");
      const target = sameOriginUrl(url.origin, clean, url.search);
      return new Response(null, {
        status: 301,
        headers: { Location: target.href },
      });
    }
    
    if (
      isSafeMethod &&
      trailingSlash === "always" &&
      pathname !== "/" &&
      !pathname.endsWith("/") &&
      !pathname.endsWith(".md") &&
      !shouldSkip(pathname, skipPrefixes, skipExtensions)
    ) {
      const target = sameOriginUrl(url.origin, pathname + "/", url.search);
      return new Response(null, { status: 301, headers: { Location: target.href } });
    }

    if (isSafeMethod && pathname.endsWith(".md") && !shouldSkip(pathname, skipPrefixes, skipExtensions)) {
      let assetResponse: Response | null = null;
      try {
        assetResponse = await fetch(request, { backend: markdownBackend });
      } catch {
        assetResponse = null;
      }
      if (assetResponse && assetResponse.ok) {
        const body = request.method === "HEAD" ? "" : await assetResponse.text();
        const tokens = request.method === "HEAD" ? 0 : estimateTokens(body, { tokenizer });
        return new Response(body, {
          status: 200,
          headers: buildMarkdownHeaders(tokens, cacheControl),
        });
      }
      return assetResponse ?? new Response("Not Found", { status: 404 });
    }

    if (isSafeMethod && !pathname.endsWith(".md") && !shouldSkip(pathname, skipPrefixes, skipExtensions)) {
      const ua = request.headers.get("user-agent") ?? "";
      const accept = request.headers.get("accept") ?? "";
      const bot = detectAIBot(ua);
      const fmt = negotiateFormat(accept);

      if (fmt === null && accept) {
        return new Response(
          "Not Acceptable\n\nSupported types: text/html, text/markdown\n",
          {
            status: 406,
            headers: {
              "Content-Type": "text/plain; charset=utf-8",
              Vary: "Accept",
            },
          },
        );
      }

      const serveMarkdown = shouldServeMarkdown(accept, bot.isBot);

      if (serveMarkdown) {
        const mdPath = toMarkdownPath(pathname);
        const mdRequest = new Request(sameOriginUrl(url.origin, mdPath, url.search), {
          headers: request.headers,
        });
        
        let assetResponse: Response | null = null;
        try {
          assetResponse = await fetch(mdRequest, { backend: markdownBackend });
        } catch {
          assetResponse = null;
        }

        if (assetResponse && assetResponse.ok) {
          const body = request.method === "HEAD" ? "" : await assetResponse.text();
          const tokens = request.method === "HEAD" ? 0 : estimateTokens(body, { tokenizer });
          const aiInfo: AIRequestInfo = {
            url,
            botName: bot.name,
            botVendor: bot.vendor,
            acceptHeader: accept,
            pathname,
            cacheStatus: "hit",
            tokens,
          };
          scheduleHook(waitUntil, onAIRequest, aiInfo);
          return new Response(body, {
            status: 200,
            headers: buildMarkdownHeaders(tokens, cacheControl),
          });
        }

        const cleanPath = normalizePath(pathname);
        const internalTarget = internalRedirects[cleanPath];
        if (internalTarget) {
          const targetMd = toMarkdownPath(internalTarget);
          const targetReq = new Request(sameOriginUrl(url.origin, targetMd, url.search), {
            headers: request.headers,
          });
          try {
            const targetResp = await fetch(targetReq, { backend: markdownBackend });
            if (targetResp.ok) {
              const body = request.method === "HEAD" ? "" : await targetResp.text();
              const tokens = request.method === "HEAD" ? 0 : estimateTokens(body, { tokenizer });
              const aiInfo: AIRequestInfo = {
                url,
                botName: bot.name,
                botVendor: bot.vendor,
                acceptHeader: accept,
                pathname,
                cacheStatus: "hit",
                tokens,
              };
              scheduleHook(waitUntil, onAIRequest, aiInfo);
              return new Response(body, {
                status: 200,
                headers: buildMarkdownHeaders(tokens, cacheControl, cleanPath, internalTarget),
              });
            }
          } catch {
            // fall through to external check
          }
        }

        const externalTarget = externalRedirects[cleanPath];
        if (externalTarget) {
          const body = `# Redirect\n\nThis page has moved to an external location.\n\n- **Redirect**: [${externalTarget}](${externalTarget})\n`;
          const tokens = estimateTokens(body, { tokenizer });
          const aiInfo: AIRequestInfo = {
            url,
            botName: bot.name,
            botVendor: bot.vendor,
            acceptHeader: accept,
            pathname,
            cacheStatus: "hit",
            tokens,
          };
          scheduleHook(waitUntil, onAIRequest, aiInfo);
          return new Response(body, {
            status: 200,
            headers: buildMarkdownHeaders(tokens, cacheControl, cleanPath, externalTarget),
          });
        }

        const missInfo: MissInfo = {
          url,
          botName: bot.name,
          pathname,
          acceptHeader: accept,
        };
        scheduleHook(waitUntil, onMiss, missInfo);
      }
    }

    const upstreamResponse = await fetch(request, { backend });

    if (
      !shouldSkip(pathname, skipPrefixes, skipExtensions) &&
      !pathname.endsWith(".md") &&
      upstreamResponse.headers.get("content-type")?.toLowerCase().includes("text/html")
    ) {
      const newHeaders = new Headers(upstreamResponse.headers);
      const vary = newHeaders.get("Vary");
      if (!vary) {
        newHeaders.set("Vary", "Accept");
      } else if (!vary.split(",").map((s) => s.trim().toLowerCase()).includes("accept")) {
        newHeaders.set("Vary", `${vary}, Accept`);
      }

      if (enableLinkHeader) {
        const mdPath = toMarkdownPath(pathname);
        const link = `<${mdPath}>; rel="alternate"; type="text/markdown"`;
        const existing = newHeaders.get("Link");
        newHeaders.set("Link", existing ? `${existing}, ${link}` : link);
      }

      return new Response(upstreamResponse.body, {
        status: upstreamResponse.status,
        statusText: upstreamResponse.statusText,
        headers: newHeaders,
      });
    }

    return upstreamResponse;
  };
}

export function createAEOFetchEventHandler(options: CreateAEOFastlyOptions): AEOFastlyFetchEventHandler {
  const handler = createAEORequestHandler(options);
  return async function handleEvent(event: FetchEvent): Promise<Response> {
    return handler(event.request, (p) => event.waitUntil(p));
  };
}
