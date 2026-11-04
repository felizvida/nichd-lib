import compression from "compression";

// The `compression` package decides by Accept-Encoding (brotli preferred,
// quality 4, then gzip), skips HEAD, 204/304, no-transform and already encoded
// responses, and keeps bodies under 1 KiB as they are. Its MIME filter omits
// the RIS reading-list export, so that type is added here.
export function compressResponses(options = {}) {
  return compression({
    threshold: 1024,
    filter: (req, res) =>
      /^application\/x-research-info-systems\b/i.test(
        String(res.getHeader("content-type") || ""),
      ) || compression.filter(req, res),
    ...options,
  });
}
