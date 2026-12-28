/** The only module that reads the environment. Everything else receives values as parameters. */
export interface Config {
  currency: string;
  taxRate: number;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return {
    currency: env.CURRENCY ?? 'USD',
    taxRate: Number(env.TAX_RATE ?? '0.08'),
  };
}
