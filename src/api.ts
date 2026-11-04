const base = import.meta.env.BASE_URL + "api/";
export async function readApi(
  endpoint: string,
  signal: AbortSignal,
  etag?: string,
) {
  const request = (token: string | null) =>
    fetch(base + endpoint, {
      signal,
      headers: {
        ...(etag ? { "If-None-Match": etag } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
    });
  const token = sessionStorage.getItem("nichd-access-token");
  let response = await request(token);
  if (response.status === 401 && token) {
    sessionStorage.removeItem("nichd-access-token");
    response = await request(null);
  }
  if (!response.ok && response.status !== 304) {
    const result = await response
      .json()
      .catch(() => ({ error: "Map data could not load" }));
    throw Error(result.error);
  }
  return response;
}
async function send(
  endpoint: string,
  body?: unknown,
  headers: Record<string, string> = {},
) {
  const request = (token: string | null) =>
    fetch(base + endpoint, {
      headers: {
        ...headers,
        ...(body ? { "Content-Type": "application/json" } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
    });
  const token = sessionStorage.getItem("nichd-access-token");
  let response = await request(token);
  if (response.status === 401 && token) {
    sessionStorage.removeItem("nichd-access-token");
    response = await request(null);
  }
  if (!response.ok && response.status !== 304) {
    const result = await response
      .json()
      .catch(() => ({ error: `Request failed (${response.status})` }));
    throw new Error(
      response.status === 401 ? "READ_ONLY_UNAVAILABLE" : result.error,
    );
  }
  return response;
}
export async function api<T>(endpoint: string, body?: unknown): Promise<T> {
  return (await send(endpoint, body)).json();
}
// Conditional read for polled resources: unchanged data returns no body.
export async function apiIfChanged<T>(
  endpoint: string,
  etag?: string,
): Promise<{ changed: false } | { changed: true; etag?: string; body: T }> {
  const response = await send(
    endpoint,
    undefined,
    etag ? { "If-None-Match": etag } : {},
  );
  if (response.status === 304) return { changed: false };
  return {
    changed: true,
    etag: response.headers.get("etag") ?? undefined,
    body: (await response.json()) as T,
  };
}
export async function download(endpoint: string, name: string, body?: unknown) {
  const response = await send(endpoint, body);
  const url = URL.createObjectURL(await response.blob()),
    a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
