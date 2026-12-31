import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { beforeEach, describe, it } from "node:test";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@zuplo/runtime" || specifier === "cookie") {
      return {
        shortCircuit: true,
        url: `mock:${specifier}`,
      };
    }
    if (specifier === "../modules/bff") {
      return nextResolve("../modules/bff.ts", context);
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "mock:@zuplo/runtime") {
      return {
        shortCircuit: true,
        format: "module",
        source: `
          export class ZuploContext {}
          export class ZuploRequest {}
          export const environment = {
            AUTH0_URL: "auth.example.com",
            CLIENT_ID: "test-client-id",
            CLIENT_SECRET: "test-client-secret",
            UPSTASH_URL: "https://upstash.example.com",
            UPSTASH_TOKEN: "test-upstash-token",
          };
          export const HttpProblems = {
            unauthorized(_req, _ctx, opts) {
              return new Response(JSON.stringify({ detail: opts?.detail }), {
                status: 401,
                headers: { "content-type": "application/json" },
              });
            },
            badRequest(_req, _ctx, opts) {
              return new Response(JSON.stringify({ detail: opts?.detail }), {
                status: 400,
                headers: { "content-type": "application/json" },
              });
            },
            internalServerError(_req, _ctx, opts) {
              return new Response(JSON.stringify({ detail: opts?.detail }), {
                status: 500,
                headers: { "content-type": "application/json" },
              });
            },
          };
        `,
      };
    }
    if (url === "mock:cookie") {
      return {
        shortCircuit: true,
        format: "module",
        source: `
          export function parse(header) {
            const out = {};
            for (const part of String(header || "").split(";")) {
              const idx = part.indexOf("=");
              if (idx > 0) {
                out[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
              }
            }
            return out;
          }
        `,
      };
    }
    return nextLoad(url, context);
  },
});

const { bffSessionInfo, bffToken } = await import("../modules/bff");

function makeRequest(sessionId = "sess-123") {
  return new Request("https://api.example.com/auth/bff-token", {
    headers: { cookie: `app-session=${sessionId}` },
  }) as any;
}

const fakeContext = { log: { error() {} } } as any;

describe("bff-auth getSessionState", () => {
  let calls: Array<{ url: string; body?: string }>;

  beforeEach(() => {
    calls = [];
  });

  it("returns the token for a valid (unexpired) session without deleting or refreshing", async () => {
    const validSession = {
      access_token: "valid-token",
      id_token: "id-1",
      expires_in: 3600,
      scope: "openid profile email",
      token_type: "Bearer",
      expires_on: Date.now() + 60_000,
      info: { sub: "u1", email: "a@example.com", email_verified: true },
    };

    globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, body: init?.body ? String(init.body) : undefined });
      if (url.includes("/get/sess-123")) {
        return new Response(
          JSON.stringify({ result: JSON.stringify(validSession) }),
          { status: 200 }
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof fetch;

    const res = await bffToken(makeRequest(), fakeContext);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.access_token, "valid-token");
    assert.equal(body.expires_in, 3600);
    assert.equal(calls.length, 1);
    assert.ok(calls[0].url.endsWith("/get/sess-123"));
  });

  it("deletes and rejects an expired session when no refresh_token is present", async () => {
    const expiredSession = {
      access_token: "expired-token",
      id_token: "id-1",
      expires_in: 3600,
      scope: "openid profile email",
      token_type: "Bearer",
      expires_on: Date.now() - 10_000,
      info: { sub: "u1", email: "a@example.com", email_verified: true },
    };

    globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, body: init?.body ? String(init.body) : undefined });
      if (url.includes("/get/sess-123")) {
        return new Response(
          JSON.stringify({ result: JSON.stringify(expiredSession) }),
          { status: 200 }
        );
      }
      if (url.includes("/delete/sess-123")) {
        return new Response(JSON.stringify({ result: 1 }), { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof fetch;

    const res = await bffToken(makeRequest(), fakeContext);
    assert.equal(res.status, 401);
    assert.ok(calls.some((c) => c.url.includes("/delete/sess-123")));
  });

  it("refreshes an expired session with refresh_token, stores flattened state, and returns the new token", async () => {
    const expiredSession = {
      access_token: "old-token",
      refresh_token: "ref-1",
      id_token: "id-1",
      expires_in: 3600,
      scope: "openid profile email",
      token_type: "Bearer",
      expires_on: Date.now() - 10_000,
      info: { sub: "u1", email: "a@example.com", email_verified: true },
    };

    let savedState: Record<string, unknown> | undefined;

    globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const bodyStr = init?.body ? String(init.body) : undefined;
      calls.push({ url, body: bodyStr });
      if (url.includes("/get/sess-123")) {
        return new Response(
          JSON.stringify({ result: JSON.stringify(expiredSession) }),
          { status: 200 }
        );
      }
      if (url.endsWith("/oauth/token")) {
        return new Response(
          JSON.stringify({
            access_token: "new-token",
            id_token: "id-2",
            expires_in: 7200,
            scope: "openid profile email",
            token_type: "Bearer",
          }),
          { status: 200 }
        );
      }
      if (url.includes("/set/sess-123")) {
        savedState = JSON.parse(bodyStr!);
        return new Response(JSON.stringify({ result: "OK" }), { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof fetch;

    const res = await bffToken(makeRequest(), fakeContext);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.access_token, "new-token");
    assert.equal(body.expires_in, 7200);

    assert.ok(savedState, "expected refreshed session to be saved");
    if (!savedState) {
      throw new Error("expected refreshed session to be saved");
    }
    assert.equal(savedState.access_token, "new-token");
    assert.equal(savedState.expires_in, 7200);
    assert.equal(savedState.refresh_token, "ref-1");
    assert.equal("tokenResponse" in savedState, false);
    assert.deepEqual(savedState.info, expiredSession.info);
  });

  it("returns user info from bffSessionInfo for a valid session", async () => {
    const validSession = {
      access_token: "valid-token",
      id_token: "id-1",
      expires_in: 3600,
      scope: "openid profile email",
      token_type: "Bearer",
      expires_on: Date.now() + 60_000,
      info: { sub: "u1", email: "a@example.com", email_verified: true },
    };

    globalThis.fetch = (async (input: string | URL) => {
      const url = String(input);
      if (url.includes("/get/sess-123")) {
        return new Response(
          JSON.stringify({ result: JSON.stringify(validSession) }),
          { status: 200 }
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof fetch;

    const res = await bffSessionInfo(makeRequest(), fakeContext);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body, validSession.info);
  });
});
