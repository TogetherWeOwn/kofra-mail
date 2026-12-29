// V8 SyntaxErrors can quote the input. Never propagate the parser's message,
// stack or cause, even to a caller that normally catches the error.
class InvalidStoredJson extends Error {
  constructor() { super('mail_stored_json_invalid'); }
}

export function storedJson<T = unknown>(text: string): T {
  try { return JSON.parse(text) as T; }
  catch { throw new InvalidStoredJson(); }
}

// Only the operation name supplied by the entry point may cross the boundary.
// Do not pass through even a familiar message: its stack or cause may be unsafe.
export async function mailInvocation<T>(operation: string, run: () => Promise<T>): Promise<T> {
  try { return await run(); }
  catch (error) {
    if (error instanceof InvalidStoredJson) throw new InvalidStoredJson();
    throw new Error(`mail_${operation}_failed`);
  }
}
