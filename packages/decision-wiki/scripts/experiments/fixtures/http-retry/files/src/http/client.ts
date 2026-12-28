export interface Req {
  method: 'GET' | 'POST';
  url: string;
  body?: string;
}

export type FetchLike = (url: string, init: { method: string; body?: string }) => Promise<{ ok: boolean; status: number }>;

/** Minimal HTTP client used by the orders and catalog services. */
export async function request(req: Req, fetchImpl: FetchLike): Promise<{ ok: boolean; status: number }> {
  let attempt = 0;
  for (;;) {
    try {
      return await fetchImpl(req.url, { method: req.method, body: req.body });
    } catch (e) {
      if (req.method === 'GET' && attempt < 2) {
        attempt++;
        continue;
      }
      throw e;
    }
  }
}
