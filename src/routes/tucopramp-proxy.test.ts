import { createHash } from "crypto";
import http from "http";
import type { AddressInfo } from "net";
import request from "supertest";
import { _resetParsedEnvForTests } from "../lib/env";
import { _resetErrorReportingForTests } from "../lib/errorReporting";
import { metricsRegistry } from "../lib/metrics";
import { hasUnsafePathSegment } from "./tucopramp-proxy";

const mockCaptureMessage = jest.fn();
jest.mock("../lib/sentry", () => {
  const actual = jest.requireActual("../lib/sentry");
  return {
    ...actual,
    Sentry: {
      ...actual.Sentry,
      captureMessage: (...args: unknown[]) => mockCaptureMessage(...args),
    },
  };
});

const REAL_FETCH = global.fetch;

// Capture every outbound upstream call the proxy makes so per-test
// assertions can inspect method / url / headers / body without a
// real network hop.
interface CapturedCall {
  url: string;
  init: {
    method?: string;
    headers?: Headers;
    body?: Buffer | undefined;
  };
}
let captured: CapturedCall[] = [];
let nextUpstreamResponse: {
  status: number;
  body: Buffer;
  headers: Record<string, string>;
} = {
  status: 200,
  body: Buffer.from("{}"),
  headers: { "Content-Type": "application/json" },
};

async function bodyToBuffer(body: unknown): Promise<Buffer | undefined> {
  if (body === undefined || body === null) return undefined;
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (typeof body === "string") return Buffer.from(body);
  // Node fetch may hand off a ReadableStream when the request body is
  // wrapped by Headers/Blob. In this test suite we always send Buffers
  // directly so this branch is defensive; drain and concat.
  if (typeof (body as { getReader?: unknown }).getReader === "function") {
    const reader = (body as ReadableStream<Uint8Array>).getReader();
    const chunks: Uint8Array[] = [];
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) chunks.push(value);
    }
    return Buffer.concat(chunks.map((c) => Buffer.from(c)));
  }
  return undefined;
}

function installMockFetch(): void {
  global.fetch = (async (input: unknown, init?: RequestInit) => {
    const url =
      typeof input === "string"
        ? input
        : (input as { toString(): string }).toString();
    captured.push({
      url,
      init: {
        method: init?.method,
        headers:
          init?.headers instanceof Headers
            ? init.headers
            : new Headers(init?.headers),
        body: await bodyToBuffer(init?.body),
      },
    });
    return new Response(nextUpstreamResponse.body, {
      status: nextUpstreamResponse.status,
      headers: nextUpstreamResponse.headers,
    });
  }) as typeof global.fetch;
}

// Env is validated + frozen at first `env` access. Reset the parsed
// cache before each test so per-test env flips take effect.
function setEnv(vars: Record<string, string | undefined>): void {
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) {
      delete process.env[k];
    } else {
      process.env[k] = v;
    }
  }
  _resetParsedEnvForTests();
}

beforeEach(() => {
  captured = [];
  nextUpstreamResponse = {
    status: 200,
    body: Buffer.from("{}"),
    headers: { "Content-Type": "application/json" },
  };
  installMockFetch();
  setEnv({
    TUCOPRAMP_PROXY_ENABLED: "true",
    TUCOPRAMP_UPSTREAM_URL: "https://api.ramp.tucop.xyz",
    TUCOPRAMP_CONSUMER_KEY_PROD: "tcr_prod_test_key_cafebabe",
  });
});

afterEach(() => {
  global.fetch = REAL_FETCH;
  setEnv({
    TUCOPRAMP_PROXY_ENABLED: undefined,
    TUCOPRAMP_UPSTREAM_URL: undefined,
    TUCOPRAMP_CONSUMER_KEY_PROD: undefined,
  });
});

// Import AFTER installMockFetch runs in beforeEach: app.ts is loaded
// once per suite, but its route handlers close over the current
// global.fetch reference (Node fetch does not bind at module load).
import { app } from "../app";

describe("GET /health/tucopramp-proxy", () => {
  it("exposes enabled + upstream but never the consumer key", async () => {
    const res = await request(app).get("/health/tucopramp-proxy");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      enabled: true,
      upstream: "https://api.ramp.tucop.xyz",
    });
    // Whitelist assertion: no key field, no key value, at any depth.
    const asString = JSON.stringify(res.body);
    expect(asString).not.toContain("tcr_");
    expect(asString).not.toContain("key");
  });

  it("shape stays the same when the kill switch is OFF (enabled:false, upstream still visible)", async () => {
    setEnv({ TUCOPRAMP_PROXY_ENABLED: "false" });
    const res = await request(app).get("/health/tucopramp-proxy");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      enabled: false,
      upstream: "https://api.ramp.tucop.xyz",
    });
  });
});

describe("ALL /api/tucopramp/p2p/*", () => {
  it("T1: GET passes wallet-signed headers unchanged + injects X-TuCOPRamp-Key", async () => {
    // Wallet spec §3: X-Wallet-Address, X-Wallet-Timestamp,
    // X-Wallet-Signature, Idempotency-Key MUST reach upstream verbatim.
    // Backend injects X-TuCOPRamp-Key with the consumer key.
    const res = await request(app)
      .get("/api/tucopramp/p2p/banks?limit=10")
      .set("X-Wallet-Address", "0x81dCf9160237D0EF0d4db27CFb2EA9743547f882")
      .set("X-Wallet-Timestamp", "1735689600")
      .set("X-Wallet-Signature", "0xdeadbeef")
      .set("Idempotency-Key", "idem-abc-123");
    expect(res.status).toBe(200);
    expect(captured).toHaveLength(1);
    const call = captured[0]!;
    expect(call.url).toBe("https://api.ramp.tucop.xyz/p2p/banks?limit=10");
    expect(call.init.method).toBe("GET");
    const h = call.init.headers!;
    expect(h.get("X-Wallet-Address")).toBe(
      "0x81dCf9160237D0EF0d4db27CFb2EA9743547f882",
    );
    expect(h.get("X-Wallet-Timestamp")).toBe("1735689600");
    expect(h.get("X-Wallet-Signature")).toBe("0xdeadbeef");
    expect(h.get("Idempotency-Key")).toBe("idem-abc-123");
    expect(h.get("X-TuCOPRamp-Key")).toBe("tcr_prod_test_key_cafebabe");
  });

  it("T2: POST with JSON body forwards bytes verbatim (SHA256 identical)", async () => {
    // Guard against a middleware that JSON.parse + re-stringify the
    // request body, which would reorder keys / re-quote strings /
    // rewrite whitespace and break the EIP-191 signature check
    // upstream. SHA256 of the wallet-sent bytes must match SHA256 of
    // the bytes the proxy forwarded.
    // Intentionally non-canonical JSON (space after colon, trailing
    // newline) to prove the proxy does NOT round-trip through
    // JSON.parse. Send as a string with an explicit octet-stream
    // Content-Type so supertest / superagent do not JSON-serialise
    // the payload behind our back; the assertion cares about what
    // the proxy FORWARDS, not the specific Content-Type on the wire
    // for the test scaffolding (a real wallet posts with
    // application/json + the wallet's exact bytes).
    const payloadString =
      '{"orderId":"ord_123", "amountCop":50000 ,"walletAddress":"0x81dc"}\n';
    const payload = Buffer.from(payloadString);
    const expectedHash = createHash("sha256").update(payload).digest("hex");

    const res = await request(app)
      .post("/api/tucopramp/p2p/orders")
      .set("Content-Type", "application/octet-stream")
      .set("X-Wallet-Address", "0x81dc")
      .set("X-Wallet-Signature", "0xsig")
      .send(payload);
    expect(res.status).toBe(200);
    expect(captured).toHaveLength(1);
    const forwardedBody = captured[0]!.init.body;
    expect(forwardedBody).toBeDefined();
    const forwardedHash = createHash("sha256")
      .update(forwardedBody!)
      .digest("hex");
    expect(forwardedHash).toBe(expectedHash);
    expect(forwardedBody!.equals(payload)).toBe(true);
  });

  it("T3: multipart forwards Content-Type with boundary intact + body bytes verbatim", async () => {
    // Multipart proof upload (POST /orders/{id}/proof). Content-Type
    // carries the boundary marker the wallet chose; if the proxy
    // reassembles the multipart body, the boundary will not match
    // what the header advertises and the upstream parser fails.
    const boundary = "----WalletBoundary_9a8b7c6d5e4f3a2b";
    const multipartBody = Buffer.concat([
      Buffer.from(`--${boundary}\r\n`),
      Buffer.from(
        'Content-Disposition: form-data; name="proof"; filename="receipt.jpg"\r\n',
      ),
      Buffer.from("Content-Type: image/jpeg\r\n\r\n"),
      // Fake JPEG magic bytes + tiny payload
      Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]),
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const expectedHash = createHash("sha256")
      .update(multipartBody)
      .digest("hex");

    const res = await request(app)
      .post("/api/tucopramp/p2p/orders/ord_123/proof")
      .set("Content-Type", `multipart/form-data; boundary=${boundary}`)
      .set("X-Wallet-Address", "0x81dc")
      .set("X-Wallet-Signature", "0xsig")
      .send(multipartBody);
    expect(res.status).toBe(200);
    expect(captured).toHaveLength(1);
    const call = captured[0]!;
    // Content-Type WITH boundary passed verbatim.
    expect(call.init.headers!.get("Content-Type")).toBe(
      `multipart/form-data; boundary=${boundary}`,
    );
    // Body bytes byte-identical to what the wallet sent.
    const forwardedBody = call.init.body;
    expect(forwardedBody).toBeDefined();
    expect(forwardedBody!.equals(multipartBody)).toBe(true);
    expect(createHash("sha256").update(forwardedBody!).digest("hex")).toBe(
      expectedHash,
    );
  });

  it('T4: kill switch OFF returns 503 { code: "proxy_disabled" } without touching upstream', async () => {
    setEnv({ TUCOPRAMP_PROXY_ENABLED: "false" });
    const res = await request(app)
      .post("/api/tucopramp/p2p/orders")
      .set("X-Wallet-Address", "0x81dc")
      .send({ any: "payload" });
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ code: "proxy_disabled" });
    // Critical: zero upstream calls when disabled.
    expect(captured).toHaveLength(0);
  });

  it("T5: upstream 4xx / 5xx forwards status + body without modifying the error envelope", async () => {
    // Simulate upstream returning a canonical error envelope with a
    // request_id (backend logs but does NOT rewrite / strip it).
    const errorEnvelope = {
      code: "insufficient_liquidity",
      message: "no counterparty at this size in the current window",
      request_id: "req_upstream_abc123",
    };
    nextUpstreamResponse = {
      status: 422,
      body: Buffer.from(JSON.stringify(errorEnvelope)),
      headers: { "Content-Type": "application/json", "Retry-After": "17" },
    };
    const res = await request(app)
      .post("/api/tucopramp/p2p/orders")
      .set("Content-Type", "application/json")
      .set("X-Wallet-Address", "0x81dc")
      .send({ orderId: "ord_new" });
    expect(res.status).toBe(422);
    // Body byte-identical.
    expect(res.body).toEqual(errorEnvelope);
    // Retry-After echoed for the wallet's backoff logic.
    expect(res.headers["retry-after"]).toBe("17");
    // Content-Type passed through so the wallet parses as JSON.
    expect(res.headers["content-type"]).toMatch(/^application\/json/);
  });

  it.each([
    ["client_order_not_available", "application/json; charset=utf-8"],
    ["person_limit_exceeded", "application/problem+json"],
    ["deposit_locked_by_admin", "application/json"],
  ])("passes an upstream 409 %s through untouched", async (code, type) => {
    const raw = JSON.stringify({ code, message: "from upstream", limit: null });
    nextUpstreamResponse = {
      status: 409,
      body: Buffer.from(raw),
      headers: { "Content-Type": type },
    };
    const res = await request(app)
      .post("/api/tucopramp/p2p/orders")
      .set("Content-Type", "application/json")
      .send({ orderId: "ord_new" })
      .buffer(true)
      .parse((r, cb) => {
        let text = "";
        r.on("data", (chunk: Buffer) => (text += chunk.toString("utf8")));
        r.on("end", () => cb(null, text));
      });
    expect(res.status).toBe(409);
    expect(res.body).toBe(raw);
    expect(res.headers["content-type"]).toBe(type);
  });

  it("T6: missing consumer key returns proxy_misconfigured (guard against silent-degrade)", async () => {
    setEnv({ TUCOPRAMP_CONSUMER_KEY_PROD: undefined });
    const res = await request(app)
      .get("/api/tucopramp/p2p/banks")
      .set("X-Wallet-Address", "0x81dc");
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ code: "proxy_misconfigured" });
    expect(captured).toHaveLength(0);
  });

  it("T7: missing upstream URL returns proxy_misconfigured", async () => {
    setEnv({ TUCOPRAMP_UPSTREAM_URL: undefined });
    const res = await request(app)
      .get("/api/tucopramp/p2p/banks")
      .set("X-Wallet-Address", "0x81dc");
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ code: "proxy_misconfigured" });
    expect(captured).toHaveLength(0);
  });

  it("T8: paths outside the allowlist fall through to the app 404 handler (never reach upstream)", async () => {
    // Wallet spec §2 + §7 scope the proxy to the P2P ramp plus the platform
    // API. Any other path under /api/tucopramp/* must NOT proxy: it should
    // hit the app's 404 handler so consumer-key budget is not spent on a
    // wallet mistake.
    const res = await request(app)
      .get("/api/tucopramp/admin/reset")
      .set("X-Wallet-Address", "0x81dc");
    expect(res.status).toBe(404);
    expect(captured).toHaveLength(0);
  });

  it("T9: forwards HTTP cache-semantic response headers (Cache-Control, ETag, Last-Modified, Vary)", async () => {
    // TuCOPRamp `GET /p2p/limits` and `GET /p2p/banks`
    // emit `Cache-Control: public, max-age=<n>`. Consumers that respect
    // HTTP caching semantics need the header to serve conditional or
    // fresh responses correctly; dropping it silently forces every hit
    // to round-trip and defeats the upstream cache hint. `ETag` +
    // `Last-Modified` support conditional GET. `Vary` keeps caches
    // honest when the response differs by consumer key.
    nextUpstreamResponse = {
      status: 200,
      body: Buffer.from(
        JSON.stringify({
          min_order_cop: 100000,
          max_order_cop: 500000,
          max_daily_cop: 1000000,
          max_monthly_cop: 3000000,
        }),
      ),
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "public, max-age=300",
        ETag: 'W/"abc123"',
        "Last-Modified": "Wed, 02 Sep 2026 22:40:00 GMT",
        Vary: "X-TuCOPRamp-Key",
      },
    };
    const res = await request(app).get("/api/tucopramp/p2p/limits");
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("public, max-age=300");
    expect(res.headers["etag"]).toBe('W/"abc123"');
    expect(res.headers["last-modified"]).toBe("Wed, 02 Sep 2026 22:40:00 GMT");
    expect(res.headers["vary"]).toBe("X-TuCOPRamp-Key");
    expect(res.headers["content-type"]).toMatch(/^application\/json/);
  });

  it("T10: cache-semantic headers absent upstream are absent downstream (no synthesis)", async () => {
    // Passthrough discipline: the proxy MUST NOT invent cache headers
    // the upstream did not emit. Otherwise a wallet-side cache could
    // incorrectly hold onto data the upstream considered dynamic.
    nextUpstreamResponse = {
      status: 200,
      body: Buffer.from('{"ok":true}'),
      headers: { "Content-Type": "application/json" },
    };
    const res = await request(app).get("/api/tucopramp/p2p/banks");
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBeUndefined();
    expect(res.headers["etag"]).toBeUndefined();
    expect(res.headers["last-modified"]).toBeUndefined();
    expect(res.headers["vary"]).toBeUndefined();
  });
});

describe("ALL /api/tucopramp platform routes (Bridge-backed ramp)", () => {
  it("forwards a party session request with its session header + the consumer key", async () => {
    const res = await request(app)
      .get("/api/tucopramp/direct/parties/me")
      .set("X-TuCOPRamp-Party-Session", "tps_session_token");
    expect(res.status).toBe(200);
    expect(captured).toHaveLength(1);
    const call = captured[0]!;
    expect(call.url).toBe("https://api.ramp.tucop.xyz/direct/parties/me");
    expect(call.init.headers!.get("X-TuCOPRamp-Party-Session")).toBe(
      "tps_session_token",
    );
    expect(call.init.headers!.get("X-TuCOPRamp-Key")).toBe(
      "tcr_prod_test_key_cafebabe",
    );
  });

  it("does not forward TuCOPRamp-Version (upstream reads no version header)", async () => {
    // Upstream serves a single API version and reads no version header; its
    // own OpenAPI marks the response header deprecated. Forwarding it
    // suggested a pinning behaviour that never existed.
    const res = await request(app)
      .get("/api/tucopramp/direct/withdrawals/wdr_1")
      .set("X-TuCOPRamp-Party-Session", "tps_session_token")
      .set("TuCOPRamp-Version", "2026-10-08");
    expect(res.status).toBe(200);
    expect(captured[0]!.init.headers!.get("TuCOPRamp-Version")).toBeNull();
  });

  it.each([
    ["POST", "/sessions/wallet/nonce"],
    ["POST", "/sessions/wallet"],
    ["POST", "/parties"],
    ["GET", "/destinations"],
    ["POST", "/destinations/dst_1/confirm"],
    ["POST", "/quotes"],
    ["GET", "/payments/op_1"],
    ["POST", "/withdrawals"],
    ["GET", "/deposits/dep_1"],
  ])("%s /direct%s reaches upstream at the same path", async (method, path) => {
    const verb = method.toLowerCase() as "get" | "post";
    const call = request(app)[verb](`/api/tucopramp/direct${path}`);
    const req = call.set("X-TuCOPRamp-Party-Session", "tps_session_token");
    const res =
      method === "POST"
        ? await req.set("Content-Type", "application/json").send("{}")
        : await req;
    expect(res.status).toBe(200);
    expect(captured).toHaveLength(1);
    expect(captured[0]!.url).toBe(`https://api.ramp.tucop.xyz/direct${path}`);
    expect(captured[0]!.init.method).toBe(method);
  });

  it.each([
    ["POST", "/parties"],
    ["GET", "/parties/me"],
    ["GET", "/destinations"],
    ["POST", "/quotes"],
    ["POST", "/payments"],
    ["GET", "/withdrawals/wdr_1"],
    ["POST", "/deposits"],
  ])(
    "%s %s without a party session never reaches upstream with the consumer key",
    async (method, path) => {
      const req = request(app)[method.toLowerCase() as "get" | "post"](
        `/api/tucopramp/direct${path}`,
      );
      const res =
        method === "POST"
          ? await req.set("Content-Type", "application/json").send("{}")
          : await req;
      expect(res.status).toBe(401);
      expect(res.body.code).toBe("party_session_required");
      expect(captured).toHaveLength(0);
    },
  );

  it("revokes a party session through DELETE /sessions/current", async () => {
    const res = await request(app)
      .delete("/api/tucopramp/direct/sessions/current")
      .set("X-TuCOPRamp-Party-Session", "tps_session_token");
    expect(res.status).toBe(200);
    expect(captured[0]!.url).toBe(
      "https://api.ramp.tucop.xyz/direct/sessions/current",
    );
    expect(captured[0]!.init.method).toBe("DELETE");
    expect(captured[0]!.init.headers!.get("X-TuCOPRamp-Party-Session")).toBe(
      "tps_session_token",
    );
  });

  it.each([
    "/admin/orders",
    "/consumers/me",
    "/events",
    "/prereg/status",
    "/partiesx",
    "/rates",
  ])("%s is not proxied", async (path) => {
    const res = await request(app).get(`/api/tucopramp${path}`);
    expect(res.status).toBe(404);
    expect(captured).toHaveLength(0);
  });
});

describe("ALL /api/tucopramp/v1/* (retired version prefix)", () => {
  it.each([
    "/v1/p2p/banks",
    "/v1/p2p/onramp/orders",
    "/v1/sessions/wallet",
    "/v1/parties/me",
  ])("%s answers 410 without touching upstream", async (path) => {
    // Upstream deleted its /v1 alias, so forwarding would spend consumer-key
    // budget on a guaranteed 404. 410 names the real problem instead: the
    // caller is a build from before the paths lost their version.
    const res = await request(app).get(`/api/tucopramp${path}`);
    expect(res.status).toBe(410);
    expect(res.body).toEqual({ code: "versioned_path_removed" });
    expect(captured).toHaveLength(0);
  });

  it("answers 410 on the bare /v1 path", async () => {
    const res = await request(app).get("/api/tucopramp/v1");
    expect(res.status).toBe(410);
    expect(res.body).toEqual({ code: "versioned_path_removed" });
    expect(captured).toHaveLength(0);
  });

  it("answers 410 on a POST too, body and all", async () => {
    const res = await request(app)
      .post("/api/tucopramp/v1/p2p/onramp/orders")
      .set("Content-Type", "application/json")
      .send('{"wallet_address":"0x1111111111111111111111111111111111111111"}');
    expect(res.status).toBe(410);
    expect(res.body).toEqual({ code: "versioned_path_removed" });
    expect(captured).toHaveLength(0);
  });

  it("answers 410 even with the kill switch OFF", async () => {
    // An old client deserves the same clear signal whether or not the ramp
    // is up; the answer does not depend on the switch.
    setEnv({ TUCOPRAMP_PROXY_ENABLED: "false" });
    const res = await request(app).get("/api/tucopramp/v1/p2p/banks");
    expect(res.status).toBe(410);
    expect(res.body).toEqual({ code: "versioned_path_removed" });
    expect(captured).toHaveLength(0);
  });

  it("leaves /v10 alone: only the exact /v1 segment is retired", async () => {
    const res = await request(app).get("/api/tucopramp/v10/p2p/banks");
    expect(res.status).toBe(404);
    expect(res.body).not.toEqual({ code: "versioned_path_removed" });
    expect(captured).toHaveLength(0);
  });
});

describe("upstream prefix allowlist (unversioned)", () => {
  const platform: ReadonlyArray<[string, boolean]> = [
    ["/sessions/wallet/nonce", true],
    ["/parties/me", true],
    ["/destinations", true],
    ["/quotes/qt_1", true],
    ["/payments/op_1", true],
    ["/withdrawals/wdr_1", true],
    ["/deposits/dep_1", true],
    ["/document-types", false],
  ];

  it("forwards /p2p at the same path", async () => {
    const res = await request(app).get("/api/tucopramp/p2p/banks");
    expect(res.status).toBe(200);
    expect(captured[0]!.url).toBe("https://api.ramp.tucop.xyz/p2p/banks");
  });

  it.each(platform.map(([p, session]) => ["/direct", p, session] as const))(
    "%s%s forwards upstream at the same path",
    async (root, path, needsSession) => {
      const call = request(app).get(`/api/tucopramp${root}${path}`);
      const res = needsSession
        ? await call.set("X-TuCOPRamp-Party-Session", "tps_session_token")
        : await call;
      expect(res.status).toBe(200);
      expect(captured).toHaveLength(1);
      expect(captured[0]!.url).toBe(
        `https://api.ramp.tucop.xyz/direct${path}`,
      );
    },
  );

  it.each([
    "/direct/limits",
    "/direct/rates",
    "/direct/unknown",
    "/direct",
    "/ramp/p2p-site",
    "/direct/p2p/banks",
  ])("%s is not proxied", async (path) => {
    const res = await request(app).get(`/api/tucopramp${path}`);
    expect(res.status).toBe(404);
    expect(captured).toHaveLength(0);
  });

  it.each(["/direct/parties/me", "/direct/withdrawals", "/direct/deposits"])(
    "%s needs the caller's party session",
    async (path) => {
      const res = await request(app).get(`/api/tucopramp${path}`);
      expect(res.status).toBe(401);
      expect(res.body.code).toBe("party_session_required");
      expect(captured).toHaveLength(0);
    },
  );

  it("keeps the query string", async () => {
    await request(app)
      .get("/api/tucopramp/direct/destinations?limit=5")
      .set("X-TuCOPRamp-Party-Session", "tps_session_token");
    expect(captured[0]!.url).toBe(
      "https://api.ramp.tucop.xyz/direct/destinations?limit=5",
    );
  });
});

describe("platform routes outside /direct", () => {
  it.each([
    ["GET", "/ramp/parties/me"],
    ["POST", "/ramp/quotes"],
    ["GET", "/ramp/withdrawals"],
    ["GET", "/parties/me"],
    ["POST", "/payments"],
    ["POST", "/sessions/wallet"],
    ["GET", "/document-types"],
  ])("%s %s is not proxied", async (method, path) => {
    const call =
      method === "GET"
        ? request(app).get(`/api/tucopramp${path}`)
        : request(app).post(`/api/tucopramp${path}`).set("Content-Type", "application/json").send("{}");
    const res = await call.set("X-TuCOPRamp-Party-Session", "tps_session_token");
    expect(res.status).toBe(404);
    expect(captured).toHaveLength(0);
  });

  it("echoes the deprecation headers upstream sends", async () => {
    nextUpstreamResponse = {
      status: 200,
      body: Buffer.from("{}"),
      headers: {
        "Content-Type": "application/json",
        Deprecation: "true",
        Sunset: "Wed, 16 Dec 2026 00:00:00 GMT",
        Link: '<https://admin.ramp.tucop.xyz/docs/services#route-layout>; rel="deprecation"',
        "X-Request-Id": "req_up_1",
      },
    };
    const res = await request(app)
      .get("/api/tucopramp/direct/parties/me")
      .set("X-TuCOPRamp-Party-Session", "tps_session_token");
    expect(res.headers["deprecation"]).toBe("true");
    expect(res.headers["sunset"]).toBe("Wed, 16 Dec 2026 00:00:00 GMT");
    expect(res.headers["link"]).toContain('rel="deprecation"');
    expect(res.headers["x-upstream-request-id"]).toBe("req_up_1");
    expect(res.headers["x-request-id"]).not.toBe("req_up_1");
  });
});

describe("P2P wallet signature headers", () => {
  it("forwards the nonce, and our request id when it is a UUID", async () => {
    const walletId = "2c4e6a8b-0d1f-4a3b-9c5d-7e9f1a2b3c4d";
    const res = await request(app)
      .get("/api/tucopramp/p2p/orders")
      .set("X-Wallet-Address", "0x81dcf9160237d0ef0d4db27cfb2ea9743547f882")
      .set("X-Wallet-Timestamp", "1735689600")
      .set("X-Wallet-Nonce", "b3f1c2d4e5a60718293a4b5c6d7e8f90")
      .set("X-Wallet-Signature", "0xsig")
      .set("X-Request-Id", walletId);
    const h = captured[0]!.init.headers!;
    expect(h.get("X-Wallet-Nonce")).toBe("b3f1c2d4e5a60718293a4b5c6d7e8f90");
    expect(h.get("X-Request-Id")).toBe(walletId);
    expect(res.headers["x-request-id"]).toBe(walletId);
  });

  it("sends a fresh UUID when our request id is not a UUID", async () => {
    await request(app)
      .get("/api/tucopramp/p2p/orders")
      .set("X-Wallet-Address", "0x81dcf9160237d0ef0d4db27cfb2ea9743547f882")
      .set("X-Request-Id", "req_wallet_1");
    const sent = captured[0]!.init.headers!.get("X-Request-Id");
    expect(sent).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it("forwards X-Wallet-Content-Sha256 on the proof upload", async () => {
    const hash =
      "7ee14e915e73fa50f5249cee729f908661e0b91eebd627b73153f2840e39de74";
    await request(app)
      .post(
        "/api/tucopramp/p2p/orders/4f0c8f0e-6a55-4d0b-9a63-0d1f3f1f5a10/proof",
      )
      .set("X-Wallet-Address", "0x81dcf9160237d0ef0d4db27cfb2ea9743547f882")
      .set("X-Wallet-Timestamp", "1735689600")
      .set("X-Wallet-Nonce", "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d")
      .set("X-Wallet-Content-Sha256", hash)
      .set("X-Wallet-Signature", "0xsig")
      .attach("file", Buffer.from("receipt"), "receipt.jpg");
    const h = captured[0]!.init.headers!;
    expect(h.get("X-Wallet-Content-Sha256")).toBe(hash);
    expect(h.get("X-Wallet-Nonce")).toBe(
      "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d",
    );
  });
});

describe("X-TuCOPRamp-Client-IP", () => {
  it("forwards the end-user address on a p2p route", async () => {
    // Upstream treats this backend as a trusted relay and keys its per-IP
    // limits on this header; without it every user shares one bucket.
    const res = await request(app)
      .get("/api/tucopramp/p2p/banks")
      .set("X-Forwarded-For", "8.8.8.8");
    expect(res.status).toBe(200);
    expect(captured[0]!.init.headers!.get("X-TuCOPRamp-Client-IP")).toBe(
      "8.8.8.8",
    );
  });

  it("forwards it on platform routes too, not just the session ones", async () => {
    const res = await request(app)
      .get("/api/tucopramp/direct/withdrawals/wdr_1")
      .set("X-TuCOPRamp-Party-Session", "tps_session_token")
      .set("X-Forwarded-For", "1.1.1.1");
    expect(res.status).toBe(200);
    expect(captured[0]!.init.headers!.get("X-TuCOPRamp-Client-IP")).toBe(
      "1.1.1.1",
    );
  });

  it("forwards it on a POST as well", async () => {
    const res = await request(app)
      .post("/api/tucopramp/p2p/orders/ord_1/cancel")
      .set("Content-Type", "application/json")
      .set("X-Forwarded-For", "8.8.8.8")
      .send("{}");
    expect(res.status).toBe(200);
    expect(captured[0]!.init.headers!.get("X-TuCOPRamp-Client-IP")).toBe(
      "8.8.8.8",
    );
  });

  it.each(["10.0.0.5", "192.168.1.9", "127.0.0.1", "169.254.1.1"])(
    "sends no header when the resolved address is private (%s)",
    async (ip) => {
      // A private address collides distinct users into one bucket AND tells
      // upstream something false, which is worse than saying nothing.
      const res = await request(app)
        .get("/api/tucopramp/p2p/banks")
        .set("X-Forwarded-For", ip);
      expect(res.status).toBe(200);
      expect(
        captured[0]!.init.headers!.has("X-TuCOPRamp-Client-IP"),
      ).toBe(false);
    },
  );

  it("sends no header when the resolved address is malformed", async () => {
    const res = await request(app)
      .get("/api/tucopramp/p2p/banks")
      .set("X-Forwarded-For", "not-an-ip");
    expect(res.status).toBe(200);
    expect(captured[0]!.init.headers!.has("X-TuCOPRamp-Client-IP")).toBe(false);
  });

  it("sends no header for a loopback connection with no forwarded address", async () => {
    const res = await request(app).get("/api/tucopramp/p2p/banks");
    expect(res.status).toBe(200);
    expect(captured[0]!.init.headers!.has("X-TuCOPRamp-Client-IP")).toBe(false);
  });

  it("never forwards a client-supplied X-TuCOPRamp-Client-IP", async () => {
    // The whole attack: upstream trusts this relay's word on the header, so a
    // client that could set it would scatter its traffic over made-up
    // addresses. The value must come from the connection, never from the
    // request.
    const res = await request(app)
      .get("/api/tucopramp/p2p/banks")
      .set("X-TuCOPRamp-Client-IP", "203.0.113.7")
      .set("X-Forwarded-For", "8.8.8.8");
    expect(res.status).toBe(200);
    expect(captured[0]!.init.headers!.get("X-TuCOPRamp-Client-IP")).toBe(
      "8.8.8.8",
    );
  });

  it("drops a spoofed header entirely when the connection yields no public address", async () => {
    const res = await request(app)
      .get("/api/tucopramp/p2p/banks")
      .set("X-TuCOPRamp-Client-IP", "203.0.113.7");
    expect(res.status).toBe(200);
    expect(captured[0]!.init.headers!.has("X-TuCOPRamp-Client-IP")).toBe(false);
  });

  it("never forwards the caller's X-Forwarded-For", async () => {
    const res = await request(app)
      .get("/api/tucopramp/p2p/banks")
      .set("X-Forwarded-For", "8.8.8.8");
    expect(res.status).toBe(200);
    expect(captured[0]!.init.headers!.has("X-Forwarded-For")).toBe(false);
  });
});

describe("GET /p2p/onramp/orders (consumer-wide listing)", () => {
  it("is blocked backend-side with a 404 and never reaches upstream", async () => {
    // The upstream route lists EVERY on-ramp order of the whole consumer,
    // across all wallets, and takes no wallet filter. Exposing it to a client
    // is third-party data disclosure.
    const res = await request(app)
      .get("/api/tucopramp/p2p/onramp/orders")
      .set("X-Wallet-Address", "0x1111111111111111111111111111111111111111");
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ code: "not_found" });
    expect(captured).toHaveLength(0);
  });

  it("stays blocked with a trailing slash", async () => {
    // Upstream routes with `strict routing` off, so `/orders/` is answered as
    // `/orders`. A raw path comparison would wave this straight through.
    const res = await request(app).get("/api/tucopramp/p2p/onramp/orders/");
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ code: "invalid_path" });
    expect(captured).toHaveLength(0);
  });

  it("stays blocked with a doubled slash", async () => {
    const res = await request(app).get("/api/tucopramp/p2p//onramp/orders");
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ code: "invalid_path" });
    expect(captured).toHaveLength(0);
  });

  it("stays blocked with a query string", async () => {
    const res = await request(app).get(
      "/api/tucopramp/p2p/onramp/orders?wallet_address=0x1111111111111111111111111111111111111111",
    );
    expect(res.status).toBe(404);
    expect(captured).toHaveLength(0);
  });

  it("does not block the wallet-scoped GET /p2p/orders", async () => {
    const res = await request(app).get("/api/tucopramp/p2p/orders");
    expect(res.status).toBe(200);
    expect(captured).toHaveLength(1);
    expect(captured[0]!.url).toBe("https://api.ramp.tucop.xyz/p2p/orders");
  });

  it("does not block GET /p2p/onramp/receiving-account", async () => {
    const res = await request(app).get(
      "/api/tucopramp/p2p/onramp/receiving-account",
    );
    expect(res.status).toBe(200);
    expect(captured).toHaveLength(1);
  });
});

describe("POST /p2p/onramp/orders destination", () => {
  const SIGNER = "0x1111111111111111111111111111111111111111";
  const OTHER = "0x2222222222222222222222222222222222222222";

  it("forwards when the destination is the signing wallet", async () => {
    // Sent as a string, not a Buffer: superagent JSON-serialises a Buffer
    // under an application/json Content-Type, which would rewrite the bytes
    // before they ever reach the proxy.
    const res = await request(app)
      .post("/api/tucopramp/p2p/onramp/orders")
      .set("Content-Type", "application/json")
      .set("X-Wallet-Address", SIGNER)
      .set("X-Wallet-Signature", "0xsig")
      .send(`{"wallet_address":"${SIGNER}", "gross_amount_cop":50000 }\n`);
    expect(res.status).toBe(200);
    expect(captured).toHaveLength(1);
  });

  it("forwards the body byte-identically despite parsing it to validate", async () => {
    // The destination check parses a COPY. If it ever re-serialised the body,
    // the EIP-191 signature would break upstream -- the same invariant T2 and
    // T3 protect, asserted here on the one route that now reads the body.
    // Intentionally non-canonical JSON (space after colon, space before the
    // comma, trailing newline): if anything round-tripped the body through
    // JSON.parse + stringify, these bytes would not survive.
    const payloadString = `{"wallet_address":"${SIGNER}", "gross_amount_cop":50000 ,"cedula":"123"}\n`;
    const payload = Buffer.from(payloadString);
    const expectedHash = createHash("sha256").update(payload).digest("hex");

    const res = await request(app)
      .post("/api/tucopramp/p2p/onramp/orders")
      .set("Content-Type", "application/json")
      .set("X-Wallet-Address", SIGNER)
      .send(payloadString);
    expect(res.status).toBe(200);
    const forwardedBody = captured[0]!.init.body;
    expect(forwardedBody).toBeDefined();
    expect(createHash("sha256").update(forwardedBody!).digest("hex")).toBe(
      expectedHash,
    );
    expect(forwardedBody!.equals(payload)).toBe(true);
  });

  it("rejects a destination that is not the signer, without touching upstream", async () => {
    // Upstream deliberately does not compare the two: on-ramping to someone
    // else's wallet is a case it supports. Our product does not offer it.
    const res = await request(app)
      .post("/api/tucopramp/p2p/onramp/orders")
      .set("Content-Type", "application/json")
      .set("X-Wallet-Address", SIGNER)
      .send(`{"wallet_address":"${OTHER}"}`);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("onramp_destination_mismatch");
    expect(captured).toHaveLength(0);
  });

  it("compares addresses case-insensitively", async () => {
    const res = await request(app)
      .post("/api/tucopramp/p2p/onramp/orders")
      .set("Content-Type", "application/json")
      .set("X-Wallet-Address", "0x1111111111111111111111111111111111111111")
      .send('{"wallet_address":"0x1111111111111111111111111111111111111111"}');
    expect(res.status).toBe(200);
    expect(captured).toHaveLength(1);
  });

  it("accepts a checksummed header against a lowercase body", async () => {
    const checksummed = "0xAbC1111111111111111111111111111111111111";
    const res = await request(app)
      .post("/api/tucopramp/p2p/onramp/orders")
      .set("Content-Type", "application/json")
      .set("X-Wallet-Address", checksummed)
      .send(`{"wallet_address":"${checksummed.toLowerCase()}"}`);
    expect(res.status).toBe(200);
    expect(captured).toHaveLength(1);
  });

  it("rejects a non-JSON body with 400 invalid_json", async () => {
    const res = await request(app)
      .post("/api/tucopramp/p2p/onramp/orders")
      .set("Content-Type", "application/json")
      .set("X-Wallet-Address", SIGNER)
      .send("not json at all");
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ code: "invalid_json" });
    expect(captured).toHaveLength(0);
  });

  it("rejects a request with no X-Wallet-Address", async () => {
    const res = await request(app)
      .post("/api/tucopramp/p2p/onramp/orders")
      .set("Content-Type", "application/json")
      .send(`{"wallet_address":"${SIGNER}"}`);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("onramp_destination_mismatch");
    expect(captured).toHaveLength(0);
  });

  it("rejects a body with no wallet_address", async () => {
    const res = await request(app)
      .post("/api/tucopramp/p2p/onramp/orders")
      .set("Content-Type", "application/json")
      .set("X-Wallet-Address", SIGNER)
      .send('{"gross_amount_cop":50000}');
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("onramp_destination_mismatch");
    expect(captured).toHaveLength(0);
  });

  it("rejects a non-string wallet_address instead of throwing", async () => {
    // A crafted body must not turn into a 500 inside the gate.
    const res = await request(app)
      .post("/api/tucopramp/p2p/onramp/orders")
      .set("Content-Type", "application/json")
      .set("X-Wallet-Address", SIGNER)
      .send('{"wallet_address":12345}');
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("onramp_destination_mismatch");
    expect(captured).toHaveLength(0);
  });

  it("refuses the trailing-slash form before it reaches the check", async () => {
    const res = await request(app)
      .post("/api/tucopramp/p2p/onramp/orders/")
      .set("Content-Type", "application/json")
      .set("X-Wallet-Address", SIGNER)
      .send(`{"wallet_address":"${OTHER}"}`);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("invalid_path");
    expect(captured).toHaveLength(0);
  });

  it("leaves POST /p2p/offramp/orders alone", async () => {
    // The off-ramp sends COPm FROM the signer; there is no destination wallet
    // to compare, and the gate must not touch it.
    const res = await request(app)
      .post("/api/tucopramp/p2p/offramp/orders")
      .set("Content-Type", "application/json")
      .set("X-Wallet-Address", SIGNER)
      .send('{"gross_amount_copm":"50000"}');
    expect(res.status).toBe(200);
    expect(captured).toHaveLength(1);
  });

  it("leaves POST /p2p/onramp/quote alone", async () => {
    const res = await request(app)
      .post("/api/tucopramp/p2p/onramp/quote")
      .set("Content-Type", "application/json")
      .set("X-Wallet-Address", SIGNER)
      .send('{"gross_amount_cop":50000,"cedula":"123"}');
    expect(res.status).toBe(200);
    expect(captured).toHaveLength(1);
  });
});

describe("GET /document-types", () => {
  it("forwards on the consumer key alone, with no party session", async () => {
    // Upstream serves this catalogue behind the key only. Requiring a party
    // session here would make it unreachable before a session exists, which
    // is exactly when the wallet needs it to render the document picker.
    const res = await request(app).get("/api/tucopramp/direct/document-types");
    expect(res.status).toBe(200);
    expect(captured).toHaveLength(1);
    expect(captured[0]!.url).toBe(
      "https://api.ramp.tucop.xyz/direct/document-types",
    );
    expect(captured[0]!.init.headers!.get("X-TuCOPRamp-Key")).toBe(
      "tcr_prod_test_key_cafebabe",
    );
  });

  it("forwards a country query string byte-identically", async () => {
    const res = await request(app).get("/api/tucopramp/direct/document-types?country=CO");
    expect(res.status).toBe(200);
    expect(captured[0]!.url).toBe(
      "https://api.ramp.tucop.xyz/direct/document-types?country=CO",
    );
  });

  it("passes upstream cache headers through so the wallet can cache it", async () => {
    nextUpstreamResponse = {
      status: 200,
      body: Buffer.from('{"document_types":[{"code":"CC"}]}'),
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "public, max-age=3600",
        ETag: 'W/"doctypes-1"',
      },
    };
    const res = await request(app).get("/api/tucopramp/direct/document-types");
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("public, max-age=3600");
    expect(res.headers["etag"]).toBe('W/"doctypes-1"');
  });
});

describe("dot segments and encoded separators (path traversal)", () => {
  const ID = "00000000-0000-0000-0000-000000000000";

  // supertest resolves dot segments on its side before sending, so these go
  // out through a bare http.request, which writes the path as given.
  async function raw(
    method: string,
    path: string,
    headers: Record<string, string> = {},
  ): Promise<{ status: number; body: { code?: string } }> {
    const server = app.listen(0);
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const { port } = server.address() as AddressInfo;
    try {
      return await new Promise((resolve, reject) => {
        const body = method === "POST" ? "{}" : undefined;
        const req = http.request(
          {
            host: "127.0.0.1",
            port,
            method,
            path,
            headers: body
              ? { ...headers, "Content-Type": "application/json" }
              : headers,
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (c: Buffer) => chunks.push(c));
            res.on("end", () => {
              const text = Buffer.concat(chunks).toString("utf8");
              let parsed: { code?: string } = {};
              try {
                parsed = JSON.parse(text) as { code?: string };
              } catch {
                parsed = {};
              }
              resolve({ status: res.statusCode ?? 0, body: parsed });
            });
          },
        );
        req.on("error", reject);
        req.end(body);
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  it.each([
    "/direct/sessions/%2e%2e/parties/x",
    "/direct/sessions/%2E%2E/parties/x",
    "/direct/sessions/.%2e/parties/x",
    "/direct/sessions/%2e./parties/x",
    "/direct/sessions/../parties/x",
    "/direct/./parties/x",
    "/direct/sessions/%2e/x",
    "/direct/sessions/a%2f..%2fparties",
    "/direct/sessions/a%2F..%2Fparties",
    "/direct/sessions/a%5c..%5cparties",
    "/direct/sessions/a\\..\\parties",
    "/direct/sessions/%zz",
    "/p2p/onramp/%6frders",
    "/direct/sessions/p%61rties",
    "/direct/quotes/%2e%2ex",
    "/direct/quotes/a b",
    "/direct/quotes/a;b",
    "/p2p/onramp/orders/",
    "/direct//parties/x",
    "//direct/parties/x",
    "/direct/parties/x//",
    "/",
  ])("flags %s", (path) => {
    expect(hasUnsafePathSegment(path)).toBe(true);
  });

  it.each([
    "/direct/parties/x",
    "/p2p/onramp/orders",
    "/direct/quotes/a.b",
    "/direct/quotes/x..y",
    "/direct/withdrawals/wdr_1",
    "/direct/parties/pty_1~a:b",
    "/document-types",
    "",
  ])("leaves %s alone", (path) => {
    expect(hasUnsafePathSegment(path)).toBe(false);
  });

  it.each([
    ["GET", `/direct/sessions/%2e%2e/parties/${ID}`],
    ["GET", `/sessions/%2e%2e/parties/${ID}`],
    ["GET", `/ramp/sessions/%2E%2E/parties/${ID}`],
    ["GET", `/direct/sessions/.%2e/parties/${ID}`],
    ["GET", `/direct/sessions/a%2f..%2fparties/${ID}`],
    ["GET", `/direct/sessions/a%5c..%5cparties/${ID}`],
    ["GET", `/direct/sessions/../parties/${ID}`],
    ["GET", `/direct/sessions/./../parties/${ID}`],
    ["GET", `/direct/sessions/a\\..\\parties/${ID}`],
    ["GET", "/p2p/x/%2e%2e/onramp/orders"],
    ["POST", "/p2p/x/%2e%2e/onramp/orders"],
    ["POST", "/direct/sessions/%2e%2e/payments"],
    ["POST", "/direct/sessions/%2e%2e/limits"],
    ["POST", "/p2p/onramp/%6frders"],
    ["GET", "/p2p/onramp/%6frders"],
    ["GET", `/direct/sessions/p%61rties/${ID}`],
  ])("%s %s is refused before upstream", async (method, path) => {
    const res = await raw(method, `/api/tucopramp${path}`);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("invalid_path");
    expect(captured).toHaveLength(0);
  });

  it("forwards a wallet route with a query string byte-identically", async () => {
    const res = await raw("GET", "/api/tucopramp/p2p/orders?type=onramp&limit=10");
    expect(res.status).toBe(200);
    expect(captured[0]!.url).toBe(
      "https://api.ramp.tucop.xyz/p2p/orders?type=onramp&limit=10",
    );
  });

  it("does not hold the query string to the path rule", async () => {
    const res = await raw("GET", "/api/tucopramp/direct/document-types?country=C%4F&x=a%20b");
    expect(res.status).toBe(200);
    expect(captured[0]!.url).toBe(
      "https://api.ramp.tucop.xyz/direct/document-types?country=C%4F&x=a%20b",
    );
  });

  it("still forwards a normal session route", async () => {
    const res = await request(app).post("/api/tucopramp/direct/sessions");
    expect(res.status).toBe(200);
    expect(captured[0]!.url).toBe("https://api.ramp.tucop.xyz/direct/sessions");
  });

  it("still forwards a party route with a session", async () => {
    const res = await request(app)
      .get(`/api/tucopramp/direct/parties/${ID}`)
      .set("X-TuCOPRamp-Party-Session", "tps_1");
    expect(res.status).toBe(200);
    expect(captured[0]!.url).toBe(
      `https://api.ramp.tucop.xyz/direct/parties/${ID}`,
    );
  });

  it("refuses a dot segment even with a party session", async () => {
    const res = await raw("GET", `/api/tucopramp/direct/parties/a/%2e%2e/${ID}`, {
      "X-TuCOPRamp-Party-Session": "tps_1",
    });
    expect(res.status).toBe(400);
    expect(captured).toHaveLength(0);
  });

  it.each([
    ["GET", "/direct/withdrawals/%252e%252e/x"],
    ["GET", `/direct/sessions/%252e%252e/parties/${ID}`],
    ["GET", "/direct/withdrawals/%c0%ae%c0%ae/x"],
    ["GET", "/direct/withdrawals/%e2%80%a4%e2%80%a4/x"],
    ["GET", `/direct/withdrawals/..;/parties/${ID}`],
  ])("%s %s (double, overlong or look-alike encoding, or ;) is 400 before upstream", async (method, path) => {
    const res = await raw(method, `/api/tucopramp${path}`);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("invalid_path");
    expect(captured).toHaveLength(0);
  });

  it.each([
    ["GET", "/direct/withdrawals/../x"],
    ["GET", "/direct/withdrawals/%2e%2e/x"],
    ["GET", "/direct/withdrawals/..%2fx"],
    ["GET", "/direct/withdrawals/p2p/../x"],
    ["POST", "/direct/withdrawals/../x"],
    ["POST", "/direct/withdrawals/%2e%2e"],
  ])("scanner variant %s %s is 400 before upstream", async (method, path) => {
    const res = await raw(method, `/api/tucopramp${path}`);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("invalid_path");
    expect(captured).toHaveLength(0);
  });

  // No route pattern matches a ; glued to the prefix, so it is the app's 404.
  it.each(["GET", "POST"])("%s /direct/withdrawals;x is 404 and never leaves", async (method) => {
    const res = await raw(method, "/api/tucopramp/direct/withdrawals;x");
    expect(res.status).toBe(404);
    expect(captured).toHaveLength(0);
  });

  it("answers 404 to the capitalised prefix with a dot segment", async () => {
    const res = await raw("GET", "/api/tucopramp/Direct/withdrawals/%2e%2e");
    expect(res.status).toBe(404);
    expect(captured).toHaveLength(0);
  });
});

describe("X-TuCOPRamp-Client-User-Agent", () => {
  it("forwards the caller's User-Agent", async () => {
    const res = await request(app)
      .get("/api/tucopramp/p2p/banks")
      .set("User-Agent", "TuCOPWallet/1.119.0 (Android 15)");
    expect(res.status).toBe(200);
    expect(
      captured[0]!.init.headers!.get("X-TuCOPRamp-Client-User-Agent"),
    ).toBe("TuCOPWallet/1.119.0 (Android 15)");
  });

  it("caps it at 300 characters", async () => {
    const res = await request(app)
      .get("/api/tucopramp/p2p/banks")
      .set("User-Agent", "a".repeat(400));
    expect(res.status).toBe(200);
    expect(
      captured[0]!.init.headers!.get("X-TuCOPRamp-Client-User-Agent"),
    ).toHaveLength(300);
  });

  it("never forwards a caller-supplied X-TuCOPRamp-Client-User-Agent", async () => {
    const res = await request(app)
      .get("/api/tucopramp/p2p/banks")
      .set("User-Agent", "Real/1.0")
      .set("X-TuCOPRamp-Client-User-Agent", "Forged/9.9");
    expect(res.status).toBe(200);
    expect(
      captured[0]!.init.headers!.get("X-TuCOPRamp-Client-User-Agent"),
    ).toBe("Real/1.0");
  });
});

describe("upstream answers that concern the whole relay", () => {
  beforeEach(() => {
    mockCaptureMessage.mockClear();
    _resetErrorReportingForTests();
  });

  function answer(status: number, code: string): void {
    nextUpstreamResponse = {
      status,
      body: Buffer.from(JSON.stringify({ status, code, request_id: "rq_1" })),
      headers: { "Content-Type": "application/problem+json" },
    };
  }

  async function settle(): Promise<void> {
    await new Promise((r) => setImmediate(r));
  }

  it("passes a paused service through without an error event", async () => {
    answer(503, "service_paused");
    const res = await request(app)
      .post("/api/tucopramp/p2p/offramp/orders")
      .set("Content-Type", "application/json")
      .send("{}");
    await settle();
    expect(res.status).toBe(503);
    expect(res.body.code).toBe("service_paused");
    expect(mockCaptureMessage).not.toHaveBeenCalled();
  });

  it("still reports any other upstream 5xx", async () => {
    answer(503, "unavailable");
    const res = await request(app)
      .post("/api/tucopramp/p2p/offramp/orders")
      .set("Content-Type", "application/json")
      .send("{}");
    await settle();
    expect(res.status).toBe(503);
    expect(mockCaptureMessage).toHaveBeenCalledTimes(1);
  });

  it.each([
    [403, "api_key_suspended"],
    [409, "integrator_limit_exceeded"],
    [400, "client_ip_required"],
  ])("sends one warning for %s %s, throttled", async (status, code) => {
    answer(status, code);
    for (let i = 0; i < 3; i++) {
      const res = await request(app)
        .post("/api/tucopramp/p2p/offramp/orders")
        .set("Content-Type", "application/json")
        .send("{}");
      expect(res.status).toBe(status);
      expect(res.body.code).toBe(code);
    }
    await settle();
    expect(mockCaptureMessage).toHaveBeenCalledTimes(1);
    const [, ctx] = mockCaptureMessage.mock.calls[0]!;
    expect(ctx.level).toBe("warning");
    expect(ctx.tags).toMatchObject({ provider: "ramp", action: "integrator", status: code });
  });

  it("names the missing scope when our key cannot write", async () => {
    answer(403, "api_key_scope_missing");
    const res = await request(app)
      .post("/api/tucopramp/p2p/offramp/orders")
      .set("Content-Type", "application/json")
      .send("{}");
    await settle();
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("api_key_scope_missing");
    expect(mockCaptureMessage).toHaveBeenCalledTimes(1);
    expect(mockCaptureMessage.mock.calls[0]![1].tags).toMatchObject({
      action: "integrator",
      status: "api_key_scope_missing",
      missing_scope: "wallet.write",
    });
  });

  it("reports a code that concerns one user as that money call, not the integrator", async () => {
    answer(403, "origin_blocked");
    const res = await request(app)
      .post("/api/tucopramp/p2p/offramp/orders")
      .set("Content-Type", "application/json")
      .send("{}");
    await settle();
    expect(res.status).toBe(403);
    expect(mockCaptureMessage).toHaveBeenCalledTimes(1);
    expect(mockCaptureMessage.mock.calls[0]![1].tags).toMatchObject({ action: "p2p_order", status: "origin_blocked" });
  });

  it("counts a client_ip_missing warning", async () => {
    const before = await metricsRegistry.getSingleMetricAsString(
      "tucopramp_upstream_signals_total",
    );
    nextUpstreamResponse = {
      status: 201,
      body: Buffer.from("{}"),
      headers: {
        "Content-Type": "application/json",
        "TuCOPRamp-Warning": "client_ip_missing",
      },
    };
    const res = await request(app)
      .post("/api/tucopramp/p2p/offramp/orders")
      .set("Content-Type", "application/json")
      .send("{}");
    expect(res.status).toBe(201);
    const after = await metricsRegistry.getSingleMetricAsString(
      "tucopramp_upstream_signals_total",
    );
    expect(before).not.toContain('signal="client_ip_missing"');
    expect(after).toMatch(/signal="client_ip_missing"[^}]*} 1/);
  });
});

describe("client IP comes only from req.ip (trust proxy = 1)", () => {
  it("uses the last X-Forwarded-For hop, never a leading entry the caller wrote", async () => {
    const res = await request(app)
      .get("/api/tucopramp/p2p/banks")
      .set("X-Forwarded-For", "9.9.9.9, 8.8.8.8");
    expect(res.status).toBe(200);
    expect(captured[0]!.init.headers!.get("X-TuCOPRamp-Client-IP")).toBe(
      "8.8.8.8",
    );
  });

  it("ignores X-Real-IP and CF-Connecting-IP from the caller", async () => {
    const res = await request(app)
      .get("/api/tucopramp/p2p/banks")
      .set("X-Real-IP", "1.1.1.1")
      .set("CF-Connecting-IP", "9.9.9.9")
      .set("X-Forwarded-For", "8.8.8.8");
    expect(res.status).toBe(200);
    expect(captured[0]!.init.headers!.get("X-TuCOPRamp-Client-IP")).toBe(
      "8.8.8.8",
    );
    expect(captured[0]!.init.headers!.has("X-Real-IP")).toBe(false);
    expect(captured[0]!.init.headers!.has("CF-Connecting-IP")).toBe(false);
  });

  it("sends nothing when only X-Real-IP or CF-Connecting-IP carry an address", async () => {
    const res = await request(app)
      .get("/api/tucopramp/p2p/banks")
      .set("X-Real-IP", "1.1.1.1")
      .set("CF-Connecting-IP", "9.9.9.9");
    expect(res.status).toBe(200);
    expect(captured[0]!.init.headers!.has("X-TuCOPRamp-Client-IP")).toBe(false);
  });
});

describe("money calls in Sentry", () => {
  beforeEach(() => {
    mockCaptureMessage.mockClear();
    _resetErrorReportingForTests();
  });

  function answer(status: number, code: string): void {
    nextUpstreamResponse = {
      status,
      body: Buffer.from(JSON.stringify({ status, code, request_id: "rq_9", detail: "Ana 1017123456" })),
      headers: { "Content-Type": "application/problem+json" },
    };
  }

  async function settle(): Promise<void> {
    await new Promise((r) => setImmediate(r));
  }

  it("sends one warning per refused money call and code, with only the code", async () => {
    answer(422, "payment_rejected");
    for (let i = 0; i < 2; i++) {
      const res = await request(app)
        .post("/api/tucopramp/direct/payments")
        .set("X-TuCOPRamp-Party-Session", "tps_session_token")
        .set("Content-Type", "application/json")
        .send("{}");
      expect(res.status).toBe(422);
    }
    await settle();
    expect(mockCaptureMessage).toHaveBeenCalledTimes(1);
    const [msg, ctx] = mockCaptureMessage.mock.calls[0]!;
    expect(msg).toBe("upstream_failure ramp payment");
    expect(ctx.level).toBe("warning");
    expect(ctx.tags).toMatchObject({ feature: "ramp", action: "payment", status: "payment_rejected" });
    expect(JSON.stringify(ctx)).not.toContain("1017123456");
  });

  it("does not report a refused read", async () => {
    answer(404, "not_found");
    const res = await request(app)
      .get("/api/tucopramp/direct/payments/pay_1")
      .set("X-TuCOPRamp-Party-Session", "tps_session_token");
    await settle();
    expect(res.status).toBe(404);
    expect(mockCaptureMessage).not.toHaveBeenCalled();
  });

  it("tags an upstream 5xx on a money call with the operation and the code", async () => {
    answer(502, "provider_unavailable");
    const res = await request(app)
      .post("/api/tucopramp/direct/quotes")
      .set("X-TuCOPRamp-Party-Session", "tps_session_token")
      .set("Content-Type", "application/json")
      .send("{}");
    await settle();
    expect(res.status).toBe(502);
    const http = mockCaptureMessage.mock.calls.find(([m]) => String(m).startsWith("http_502"));
    expect(http).toBeDefined();
    expect(http![1].tags).toMatchObject({
      feature: "ramp",
      operation: "quote",
      error_code: "provider_unavailable",
      action: "proxy_passthrough",
    });
  });

  it("tags an unreachable upstream with the operation", async () => {
    global.fetch = (async () => {
      throw new Error("ECONNRESET");
    }) as typeof global.fetch;
    const res = await request(app)
      .post("/api/tucopramp/p2p/offramp/orders")
      .set("Content-Type", "application/json")
      .send("{}");
    await settle();
    expect(res.status).toBe(502);
    const http = mockCaptureMessage.mock.calls.find(([m]) => String(m).startsWith("http_502"));
    expect(http![1].tags).toMatchObject({
      operation: "p2p_order",
      action: "proxy_fetch",
      error_code: "upstream_unavailable",
    });
  });
});

describe("own routes under the proxy prefix", () => {
  it.each([
    ["GET", "/api/tucopramp/client-limits/"],
    ["GET", "/api/tucopramp/client-payments/"],
    ["POST", "/api/tucopramp/device/challenge/"],
    ["POST", "/api/tucopramp/device/session/"],
    ["GET", "/api/tucopramp/p2p/orders/ord_1/proof-file/"],
  ])("%s %s with a trailing slash is refused", async (method, path) => {
    const res =
      method === "GET"
        ? await request(app).get(path)
        : await request(app).post(path).set("Content-Type", "application/json").send("{}");
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("invalid_path");
    expect(captured).toHaveLength(0);
  });
});
