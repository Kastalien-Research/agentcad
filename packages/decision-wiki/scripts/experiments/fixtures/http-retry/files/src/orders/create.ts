import { request, type FetchLike } from '../http/client.ts';

export async function createOrder(order: { sku: string; qty: number }, fetchImpl: FetchLike) {
  return request({ method: 'POST', url: 'https://orders.internal/orders', body: JSON.stringify(order) }, fetchImpl);
}
