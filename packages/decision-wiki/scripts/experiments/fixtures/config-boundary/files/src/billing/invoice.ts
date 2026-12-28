export interface Line {
  sku: string;
  price: number;
  qty: number;
}

export function subtotal(lines: Line[]): number {
  return lines.reduce((s, l) => s + l.price * l.qty, 0);
}

export function total(lines: Line[], taxRate: number): number {
  const sub = subtotal(lines);
  return Math.round((sub + sub * taxRate) * 100) / 100;
}
