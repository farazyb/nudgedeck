const secrets = new Set<string>();

/** Telegram puts the token in request paths, so any bot URL shape is removed even before the token is known. */
const TOKEN_SHAPE = /\d{5,}:[A-Za-z0-9_-]{30,}/g;

export function addSecret(value: string): void {
  if (value.length >= 8) secrets.add(value);
}

export function redact(text: string): string {
  let out = text;
  for (const s of secrets) out = out.split(s).join('[hidden]');
  return out.replace(TOKEN_SHAPE, '[hidden]');
}

/** Words for a person or a log from anything thrown; never the error object, whose causes can carry request addresses. */
export function errorText(error: unknown): string {
  if (error instanceof Error) {
    const cause = error.cause instanceof Error ? ` (${error.cause.message})` : '';
    return redact(error.message + cause);
  }
  return redact(String(error));
}

export type Log = (message: string) => void;

export const stderrLog: Log = (message) => {
  process.stderr.write(`${redact(message)}\n`);
};
