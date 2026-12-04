/** Expected domain refusal. SDK translation belongs to the server adapter. */
export class RpcRefusal extends Error {
  constructor(readonly code: 'not_found' | 'forbidden' | 'conflict', message: string) { super(message); }
}

/** The host rejects RPC results holding `undefined` property values (`non_json_result`); drop them at the boundary, as JSON does. */
export function jsonResult<T>(value: T): T {
  return value === undefined ? value : JSON.parse(JSON.stringify(value)) as T;
}
