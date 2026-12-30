import { NextResponse, type NextRequest } from "next/server";

/**
 * Cheap gate only: no session cookie → login page. The real check (is the
 * session valid?) happens on the server for every page and API call.
 */
export function proxy(req: NextRequest) {
  if (!req.cookies.has("ob_session")) {
    if (req.nextUrl.pathname.startsWith("/api/")) return NextResponse.json({ ok: false, code: "UNAUTHENTICATED" }, { status: 401 });
    return NextResponse.redirect(new URL("/login", req.url));
  }
  return NextResponse.next();
}

export const config = {
  // b/ is the bill link sent to parties: no login (the token in it is the key).
  matcher: ["/((?!login|privacy|b/|api/auth|api/cron|api/whatsapp/webhook|api/whatsapp/periskope|_next/|manifest.webmanifest|sw.js|icons/|favicon.ico|robots.txt).*)"],
};
