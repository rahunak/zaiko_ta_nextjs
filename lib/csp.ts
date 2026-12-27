import { headers } from 'next/headers';

/** Nonce текущего запроса из proxy.ts: нужен для inline `<Script>` и JSON-LD. */
export async function getCspNonce(): Promise<string | undefined> {
  return (await headers()).get('x-nonce') ?? undefined;
}
