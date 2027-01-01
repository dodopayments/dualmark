import type { Handle } from "@sveltejs/kit";
import { describe, expect, it, vi } from "vitest";
import { resolveConfig } from "../src/config-validation.js";
import { createDualmarkHandle, handleRequest, type FetchLike } from "../src/handle.js";

function makeEvent(
  url: string,
  headers: Record<string, string> = {},
  fetchImpl?: FetchLike,
  method = "GET",
) {
  return {
    url: new URL(url),
    request: new Request(url, { method, headers }),
    fetch:
      fetchImpl ??
      (async () =>
        new Response("# Markdown", {
          headers: { "Content-Type": "text/markdown; charset=utf-8" },
        })),
  };
}

describe("handleRequest", () => {
  const resolved = resolveConfig({ siteUrl: "https://example.com" });

  it("fetches the markdown twin for Accept: text/markdown", async () => {
    const fetch = vi.fn(async () => new Response("# Markdown"));
    const resolve = vi.fn(async () => new Response("<html></html>"));
    const response = await handleRequest(
      makeEvent("https://example.com/posts/hello", { accept: "text/markdown" }, fetch),
      resolve,
      resolved,
    );

    expect(fetch).toHaveBeenCalledWith("/posts/hello.md", expect.any(Object));
    expect(resolve).not.toHaveBeenCalled();
    expect(await response.text()).toBe("# Markdown");
  });

  it("fetches the markdown twin for AI bot user agents", async () => {
    const fetch = vi.fn(async () => new Response("# Bot Markdown"));
    await handleRequest(
      makeEvent("https://example.com/posts/hello", { "user-agent": "GPTBot/1.0" }, fetch),
      async () => new Response("<html></html>"),
      resolved,
    );

    expect(fetch).toHaveBeenCalledWith("/posts/hello.md", expect.any(Object));
  });

  it.each([undefined, "text/markdown, text/html;q=0.5"])(
    "falls back to the HTML page when the bot's markdown twin is missing (%j)",
    async (accept) => {
      const fetch = vi.fn(async () => new Response("Not Found", { status: 404 }));
      const resolve = vi.fn(
        async () =>
          new Response("<html>About</html>", {
            headers: {
              "Content-Type": "text/html",
              Vary: "Cookie",
              Link: "</style.css>; rel=preload",
            },
          }),
      );
      const response = await handleRequest(
        makeEvent(
          "https://example.com/about",
          { "user-agent": "GPTBot/1.0", ...(accept ? { accept } : {}) },
          fetch,
        ),
        resolve,
        resolved,
      );

      expect(fetch).toHaveBeenCalledWith("/about.md", expect.any(Object));
      expect(resolve).toHaveBeenCalledOnce();
      expect(response.status).toBe(200);
      expect(await response.text()).toBe("<html>About</html>");
      expect(response.headers.get("vary")).toBe("Cookie, Accept");
      expect(response.headers.get("link")).toBe("</style.css>; rel=preload");
    },
  );

  it("preserves the twin's 404 when the client only accepts markdown", async () => {
    const fetch = vi.fn(async () => new Response("Not Found", { status: 404 }));
    const resolve = vi.fn(async () => new Response("<html></html>"));
    const response = await handleRequest(
      makeEvent("https://example.com/about", { accept: "text/markdown" }, fetch),
      resolve,
      resolved,
    );
    expect(response.status).toBe(404);
    expect(resolve).not.toHaveBeenCalled();
  });

  it.each([403, 500])("does not hide a markdown twin's %i response", async (status) => {
    const fetch = vi.fn(async () => new Response("Error", { status }));
    const resolve = vi.fn(async () => new Response("<html></html>"));
    const response = await handleRequest(
      makeEvent("https://example.com/about", { "user-agent": "GPTBot/1.0" }, fetch),
      resolve,
      resolved,
    );
    expect(response.status).toBe(status);
    expect(resolve).not.toHaveBeenCalled();
  });

  it("keeps a bot UA on HTML when it explicitly requests text/html (spec §5)", async () => {
    const fetch = vi.fn(async () => new Response("# Bot Markdown"));
    const resolve = vi.fn(
      async () => new Response("<html></html>", { headers: { "Content-Type": "text/html" } }),
    );
    const response = await handleRequest(
      makeEvent(
        "https://example.com/posts/hello",
        { "user-agent": "GPTBot/1.0", accept: "text/html" },
        fetch,
      ),
      resolve,
      resolved,
    );

    expect(fetch).not.toHaveBeenCalled();
    expect(resolve).toHaveBeenCalled();
    expect(response.headers.get("link")).toContain(
      '</posts/hello.md>; rel="alternate"; type="text/markdown"',
    );
  });

  it("returns 406 when Accept rules out HTML and markdown", async () => {
    const response = await handleRequest(
      makeEvent("https://example.com/posts/hello", { accept: "image/png" }),
      async () => new Response("<html></html>"),
      resolved,
    );

    expect(response.status).toBe(406);
    expect(response.headers.get("vary")).toBe("Accept");
  });

  it("preserves headers while adding Link alternate and Vary: Accept", async () => {
    const response = await handleRequest(
      makeEvent("https://example.com/posts/hello", { accept: "text/html" }),
      async () =>
        new Response("<html></html>", {
          headers: {
            "Content-Type": "text/html",
            Link: "</style.css>; rel=preload",
            Vary: "Cookie",
            "X-Existing": "yes",
          },
        }),
      resolved,
    );

    expect(response.headers.get("x-existing")).toBe("yes");
    expect(response.headers.get("link")).toContain("</style.css>; rel=preload");
    expect(response.headers.get("link")).toContain(
      '</posts/hello.md>; rel="alternate"; type="text/markdown"',
    );
    expect(response.headers.get("vary")).toContain("Cookie");
    expect(response.headers.get("vary")).toContain("Accept");
  });

  it("resolves direct markdown paths without negotiating again", async () => {
    const fetch = vi.fn();
    const resolve = vi.fn(async () => new Response("# Direct"));
    const response = await handleRequest(
      makeEvent("https://example.com/posts/hello.md", { accept: "text/markdown" }, fetch),
      resolve,
      resolved,
    );

    expect(fetch).not.toHaveBeenCalled();
    expect(resolve).toHaveBeenCalled();
    expect(await response.text()).toBe("# Direct");
  });

  it("injects Link alternate on HTML responses for non-GET methods (skips negotiation only)", async () => {
    const response = await handleRequest(
      makeEvent("https://example.com/posts/hello", {}, undefined, "POST"),
      async () =>
        new Response("<html><form method='post'>ok</form></html>", {
          headers: { "Content-Type": "text/html; charset=utf-8" },
        }),
      resolved,
    );

    expect(response.headers.get("link")).toContain(
      '</posts/hello.md>; rel="alternate"; type="text/markdown"',
    );
  });

  it("sets Vary: Accept on HTML even when the Link header is disabled", async () => {
    const r = resolveConfig({
      siteUrl: "https://example.com",
      middleware: { injectLinkHeader: false },
    });
    const response = await handleRequest(
      makeEvent("https://example.com/posts/hello", {
        "user-agent": "Mozilla/5.0 Chrome/130",
        accept: "text/html,*/*;q=0.8",
      }),
      async () => new Response("<html></html>", { headers: { "Content-Type": "text/html" } }),
      r,
    );

    expect((response.headers.get("vary") ?? "").toLowerCase()).toContain("accept");
    expect(response.headers.get("link")).toBeNull();
  });
});

describe("createDualmarkHandle", () => {
  function sequenceForTest(...handlers: Handle[]): Handle {
    return async ({ event, resolve }) => {
      async function run(index: number, nextEvent: typeof event): Promise<Response> {
        const handler = handlers[index];
        if (!handler) return resolve(nextEvent);
        return handler({
          event: nextEvent,
          resolve: (resolvedEvent) => run(index + 1, resolvedEvent),
        });
      }
      return run(0, event);
    };
  }

  it("composes predictably in a SvelteKit handle chain", async () => {
    const order: string[] = [];
    const first: Handle = async ({ event, resolve }) => {
      order.push("first-pre");
      const response = await resolve(event);
      order.push("first-post");
      return response;
    };
    const second: Handle = async ({ event, resolve }) => {
      order.push("second-pre");
      const response = await resolve(event);
      order.push("second-post");
      return response;
    };
    const handle = sequenceForTest(
      first,
      createDualmarkHandle({ siteUrl: "https://example.com" }),
      second,
    );

    const response = await handle({
      event: makeEvent("https://example.com/posts/hello", { accept: "text/html" }) as never,
      resolve: async () => {
        order.push("resolve");
        return new Response("<html></html>", { headers: { "Content-Type": "text/html" } });
      },
    });

    expect(order).toEqual(["first-pre", "second-pre", "resolve", "second-post", "first-post"]);
    expect(response.headers.get("link")).toContain("/posts/hello.md");
  });
});
