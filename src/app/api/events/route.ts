import { after, NextRequest, NextResponse } from "next/server";

import {
  engagementEventStoreMode,
  parseEngagementEventPayload,
  recordEngagementEvent
} from "@/lib/engagement-events";
import { apiError, logServerError, noStoreHeaders } from "@/lib/http";
import { canRevealFinalExperience } from "@/lib/preview-lifecycle";
import { anonymousClientKey, enforceRateLimit } from "@/lib/rate-limit";
import { readJsonBody, requireBrowserSameOrigin, requireBrowserSameOriginJson } from "@/lib/request-security";
import { getSession, toPublicSession } from "@/lib/session-store";

export function OPTIONS(request: NextRequest) {
  try {
    requireBrowserSameOrigin(request);
    return new NextResponse(null, { status: 204, headers: noStoreHeaders });
  } catch (error) {
    return apiError(error, { route: "/api/events", method: "OPTIONS" });
  }
}

export async function POST(request: NextRequest) {
  try {
    requireBrowserSameOriginJson(request);
    const payload = parseEngagementEventPayload(await readJsonBody(request, 32 * 1024));
    await Promise.all([
      enforceRateLimit(`events:client:${anonymousClientKey(request)}`, 240, 60),
      enforceRateLimit(`events:session:${payload.sessionId}`, 180, 60)
    ]);
    const session = await getSession(payload.sessionId);
    if (!session?.experience?.html || !canRevealFinalExperience(toPublicSession(session))) {
      return NextResponse.json({ accepted: false }, { status: 404, headers: noStoreHeaders });
    }

    const persist = async () => {
      try {
        return await recordEngagementEvent(payload);
      } catch (error) {
        // Telemetry is intentionally best-effort and must never interrupt the experience.
        logServerError(error, {
          route: "/api/events",
          method: "POST",
          sessionId: payload.sessionId,
          operation: "record_engagement_event",
          code: "event_sink_unavailable"
        });
        return false;
      }
    };

    let persisted = false;
    let persistence: "stored" | "duplicate" | "queued" | "disabled" = "disabled";
    if (engagementEventStoreMode === "memory-test") {
      persisted = await persist();
      persistence = persisted ? "stored" : "duplicate";
    } else if (engagementEventStoreMode === "neon-postgres") {
      // The generated experience uses keepalive telemetry. Schedule the durable
      // write after the 202 response so analytics can never delay the prospect.
      after(persist);
      persistence = "queued";
    }

    return NextResponse.json(
      { accepted: true, persisted, persistence },
      { status: 202, headers: noStoreHeaders }
    );
  } catch (error) {
    return apiError(error, { route: "/api/events", method: "POST" });
  }
}
