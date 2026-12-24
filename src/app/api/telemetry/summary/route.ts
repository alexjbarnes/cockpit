import { type NextRequest, NextResponse } from "next/server";
import { validateSession } from "@/server/auth";
import { getTelemetry } from "@/server/singleton";

function authenticate(req: NextRequest): boolean {
  const token = req.cookies.get("cockpit_session")?.value || req.headers.get("authorization")?.replace("Bearer ", "");
  return !!token && validateSession(token);
}

/** Whether telemetry can be stored, is on, and has anything in it. The
 *  pages ask this on opening; /api/telemetry/stats counts every record. */
export async function GET(req: NextRequest) {
  if (!authenticate(req)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const telemetry = getTelemetry();
  if (!telemetry) {
    return NextResponse.json({ error: "Telemetry not available" }, { status: 503 });
  }
  return NextResponse.json(await telemetry.summary());
}
