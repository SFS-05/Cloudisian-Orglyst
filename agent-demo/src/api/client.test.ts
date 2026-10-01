import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentApiClient, ApiError } from "./client";

afterEach(() => vi.restoreAllMocks());

describe("AgentApiClient", () => {
  it("only accepts a local backend origin", () => {
    expect(() => new AgentApiClient("https://example.com", "token")).toThrow(/local HTTP/);
  });

  it("adds the development credential without putting identity in the body", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ status: "complete" }), { status: 200 }),
    );
    const client = new AgentApiClient("http://localhost:8000", "local-token");
    await client.chat("Tell me about Account", null);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("http://localhost:8000/api/v1/agent/chat");
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer local-token");
    expect(String(init?.body)).toBe('{"message":"Tell me about Account"}');
  });

  it("rejects a callback with the wrong state before making a request", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch");
    const client = new AgentApiClient("http://localhost:8000", "local-token");
    await expect(
      client.completeSalesforce(
        "http://localhost:8000/api/v1/auth/salesforce/complete?state=wrong&code=value",
        "expected",
      ),
    ).rejects.toBeInstanceOf(ApiError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("accepts the localhost alias for the same loopback backend port", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ status: "connected" }), { status: 200 }),
    );
    const client = new AgentApiClient("http://127.0.0.1:8000", "local-token");
    await client.completeSalesforce(
      "http://localhost:8000/api/v1/auth/salesforce/complete?state=expected&code=value",
      "expected",
    );
    expect(fetchMock.mock.calls[0][0]).toBe(
      "http://127.0.0.1:8000/api/v1/auth/salesforce/callback?state=expected&code=value",
    );
    expect(client.acceptsBackendOrigin("http://evil.test:8000")).toBe(false);
    expect(client.acceptsBackendOrigin("http://localhost:9000")).toBe(false);
  });
});
