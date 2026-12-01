import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  clearMemoryEngagementEventsForTest,
  getMemoryEngagementEventsForTest
} from "@/lib/engagement-events";
import { canRevealFinalExperience } from "@/lib/preview-lifecycle";
import { getSession } from "@/lib/session-store";

import { OPTIONS, POST } from "./route";

vi.mock("@/lib/session-store", () => ({ getSession: vi.fn(), toPublicSession: vi.fn((session) => session) }));
vi.mock("@/lib/preview-lifecycle", () => ({ canRevealFinalExperience: vi.fn() }));

function request(body: unknown, headers: Record<string, string> = {}) {
  return new NextRequest("https://preview.example.com/api/events", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: "https://preview.example.com",
      "x-forwarded-for": `198.51.100.${Math.floor(Math.random() * 200) + 1}`,
      ...headers
    },
    body: JSON.stringify(body)
  });
}

describe("POST /api/events", () => {
  beforeEach(() => {
    clearMemoryEngagementEventsForTest();
    vi.restoreAllMocks();
    vi.mocked(getSession).mockResolvedValue({ id: "session_abcdefgh", experience: { html: "<html></html>" } } as never);
    vi.mocked(canRevealFinalExperience).mockReturnValue(true);
  });

  it("accepts a privacy-bounded event without returning stored context", async () => {
    const response = await POST(request({
      eventId: "heartbeat_abcdefgh",
      sessionId: "session_abcdefgh",
      event: "page_heartbeat",
      context: { seconds: 15 }
    }));

    expect(response.status).toBe(202);
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
    expect(getSession).toHaveBeenCalledWith("session_abcdefgh");
    await expect(response.json()).resolves.toEqual({
      accepted: true,
      persisted: true,
      persistence: "stored"
    });
    expect(getMemoryEngagementEventsForTest()).toEqual([
      expect.objectContaining({ event: "page_heartbeat", context: { seconds: 15 } })
    ]);
  });

  it("deduplicates a retried generated-experience event by eventId", async () => {
    const payload = {
      eventId: "evt_retry_abcdefgh",
      sessionId: "session_abcdefgh",
      event: "cta_click",
      context: { ctaId: "hero-primary" }
    };

    const first = await POST(request(payload));
    const retry = await POST(request(payload));

    await expect(first.json()).resolves.toMatchObject({
      accepted: true,
      persisted: true,
      persistence: "stored"
    });
    await expect(retry.json()).resolves.toMatchObject({
      accepted: true,
      persisted: false,
      persistence: "duplicate"
    });
    expect(getMemoryEngagementEventsForTest()).toHaveLength(1);
  });

  it("accepts only same-origin preflights without permissive CORS headers", () => {
    const response = OPTIONS(new NextRequest("https://preview.example.com/api/events", {
      method: "OPTIONS",
      headers: { Origin: "https://preview.example.com" }
    }));

    expect(response.status).toBe(204);
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
    expect(OPTIONS(new NextRequest("https://preview.example.com/api/events", {
      method: "OPTIONS",
      headers: { Origin: "https://attacker.example" }
    })).status).toBe(403);
  });

  it("rejects cross-origin, null-origin, and missing-origin writes", async () => {
    const payload = { eventId: "evt_origin_abcdefgh", sessionId: "session_abcdefgh", event: "cta_click" };
    for (const origin of ["https://attacker.example", "null", ""]) {
      const candidate = request(payload, { Origin: origin });
      if (!origin) candidate.headers.delete("origin");
      expect((await POST(candidate)).status).toBe(403);
    }
    expect(getSession).not.toHaveBeenCalled();
    expect(getMemoryEngagementEventsForTest()).toHaveLength(0);
  });

  it("rejects cross-site fetch metadata and a non-JSON content type", async () => {
    const payload = { eventId: "evt_fetch_abcdefgh", sessionId: "session_abcdefgh", event: "cta_click" };
    expect((await POST(request(payload, { "Sec-Fetch-Site": "cross-site" }))).status).toBe(403);
    expect((await POST(request(payload, { "Content-Type": "text/plain" }))).status).toBe(415);
    expect(getSession).not.toHaveBeenCalled();
  });

  it("rejects unknown or unfinished sessions before persistence", async () => {
    const payload = { eventId: "evt_session_abcdefgh", sessionId: "session_abcdefgh", event: "cta_click" };
    vi.mocked(getSession).mockResolvedValueOnce(null);
    expect((await POST(request(payload))).status).toBe(404);
    vi.mocked(canRevealFinalExperience).mockReturnValueOnce(false);
    expect((await POST(request(payload))).status).toBe(404);
    expect(getMemoryEngagementEventsForTest()).toHaveLength(0);
  });

  it("rejects non-allowlisted events before persistence", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const response = await POST(request({
      sessionId: "session_abcdefgh",
      event: "email_captured",
      context: { label: "buyer@example.com" }
    }));

    expect(response.status).toBe(400);
    expect(getMemoryEngagementEventsForTest()).toHaveLength(0);
  });
});
