import { loadConfig } from './config.ts';
import { total } from './billing/invoice.ts';

const cfg = loadConfig();
console.log(total([{ sku: 'a', price: 10, qty: 2 }], cfg.taxRate), cfg.currency);
