/** Expected, user-facing failure. The CLI prints the message and exits non-zero. */
export class VfError extends Error {
  override readonly name = 'VfError';
}
