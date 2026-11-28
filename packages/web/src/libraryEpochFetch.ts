/** A mounted view keeps its library namespace; IDs from an old tab cannot target imported rows. */
export function libraryEpochFetch(
  delegate: typeof fetch,
  origin: string,
  replaced: () => void,
): typeof fetch {
  let epoch: string | undefined;
  let initialized = false;
  let seeding: Promise<void> | undefined;
  let obsolete = false;
  const observe = (response: Response, independent = false) => {
    initialized = true;
    const reported = response.headers.get('x-brew-library-epoch');
    if (!reported || !/^[a-f0-9]{32}$/.test(reported)) return;
    if (epoch && epoch !== reported) {
      if (independent) return;
      obsolete = true;
      replaced();
      throw new Error('The library was replaced. Reload Brew before continuing.');
    }
    epoch = reported;
  };
  return async (input, init) => {
    const address = input instanceof Request ? input.url : String(input);
    const url = new URL(address, origin);
    if (url.origin !== origin || !url.pathname.startsWith('/api/')) return delegate(input, init);
    const independent = url.pathname.startsWith('/api/archive/');
    if (obsolete && !independent)
      throw new Error('The library was replaced. Reload Brew before continuing.');
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
    if (!initialized && !independent && !['GET', 'HEAD'].includes(method.toUpperCase())) {
      seeding ??= delegate(new URL('/api/health', origin))
        .then((response) => observe(response))
        .finally(() => {
          seeding = undefined;
        });
      await seeding;
    }
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    if (epoch) headers.set('X-Brew-Library-Epoch', epoch);
    const response = await delegate(input, { ...init, headers });
    observe(response, independent);
    return response;
  };
}
