import type { MetadataRoute } from "next";

/**
 * A private business app: no search engine or AI crawler should index or
 * copy any of it. (Polite bots obey this; everything else needs a login.)
 */
export default function robots(): MetadataRoute.Robots {
  return { rules: [{ userAgent: "*", disallow: "/" }] };
}
