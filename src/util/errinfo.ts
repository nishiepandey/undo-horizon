/** Safe error summary for logs: name plus platform error code/status. Never includes messages that could echo user text. */
export function errInfo(e: unknown): string {
  if (!(e instanceof Error)) return `type=${typeof e}`;
  const x = e as Error & { code?: unknown; status?: unknown; statusCode?: unknown };
  const code = typeof x.code === 'string' ? x.code.replace(/[^A-Z0-9_.-]/gi, '').slice(0, 60) : '';
  const status = typeof x.status === 'number' ? x.status : typeof x.statusCode === 'number' ? x.statusCode : '';
  return `type=${e.name}${code ? ` code=${code}` : ''}${status ? ` status=${status}` : ''}`;
}
