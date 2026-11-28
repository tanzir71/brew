/** In-process Hono routing must retain headers observed by the service-worker bridge.
 * Browser Request construction strips Origin/Sec-Fetch-* intended for network requests.
 * These private objects are never sent to the network. */
export function localHttpRequest(request: Request, observed?: HeadersInit) {
  const headers = new Headers(request.headers);
  for (const [name, value] of new Headers(observed)) headers.set(name, value);
  Object.defineProperty(request, 'headers', { value: headers });
  return request;
}
