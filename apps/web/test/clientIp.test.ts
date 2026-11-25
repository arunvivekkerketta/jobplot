import { describe, expect, it } from "vitest";
import { clientIp } from "@/lib/client-ip";

function request(headers: Record<string, string> = {}): Request {
  return new Request("http://localhost:3000/api/settings", { method: "POST", headers });
}

describe("gate 47: an absent address is null, never one shared bucket", () => {
  it("takes the left-most forwarded hop, which is the client", () => {
    expect(clientIp(request({ "x-forwarded-for": "203.0.113.5, 10.0.0.1" }))).toBe("203.0.113.5");
    expect(clientIp(request({ "x-forwarded-for": "  198.51.100.7  " }))).toBe("198.51.100.7");
  });

  it("falls back to x-real-ip when the forwarded list is missing", () => {
    expect(clientIp(request({ "x-real-ip": "203.0.113.9" }))).toBe("203.0.113.9");
    // Both present: the forwarded list wins, because that is the hop list.
    expect(
      clientIp(request({ "x-forwarded-for": "203.0.113.5", "x-real-ip": "10.0.0.1" })),
    ).toBe("203.0.113.5");
  });

  it("answers null when the deployment sent no address at all", () => {
    // The whole point: two header-less requests must not be identifiable as the
    // same caller, and the throttles must not count them as one.
    expect(clientIp(request())).toBeNull();
    expect(clientIp(request())).toBeNull();
  });

  it("answers null for blank headers instead of an empty address", () => {
    expect(clientIp(request({ "x-forwarded-for": "   " }))).toBeNull();
    expect(clientIp(request({ "x-forwarded-for": "," }))).toBeNull();
    expect(clientIp(request({ "x-real-ip": "  " }))).toBeNull();
    expect(clientIp(request({ "x-forwarded-for": "", "x-real-ip": "" }))).toBeNull();
  });
});
