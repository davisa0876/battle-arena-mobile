/**
 * Pure (React Native / i18n free) error model + classification for the API client.
 * Keeping this module dependency-free lets it be unit tested with plain Node.
 */

export type FieldErrors = Record<string, string[]>;

/**
 * - `timeout`          request exceeded a time limit (client timeout, TimeoutError).
 * - `network`          real transport failure: the request never produced an HTTP response.
 * - `validation`       HTTP 422 with (optional) per-field errors.
 * - `http`             any other non-2xx HTTP response (the server DID answer).
 * - `aborted`          the request was cancelled.
 * - `invalid_response` HTTP answered, but the body could not be understood (bad JSON / HTML on 2xx).
 * - `unknown`          anything else (misconfiguration, programming errors).
 */
export type ApiErrorKind =
  | 'timeout'
  | 'network'
  | 'validation'
  | 'http'
  | 'aborted'
  | 'invalid_response'
  | 'unknown';

export interface ApiErrorMeta {
  kind?: ApiErrorKind;
  /** Stable API error code from the `{ message, code, errors }` envelope. */
  code?: string;
  /** `x-request-id` / `x-correlation-id` response header, for support / log correlation. */
  correlationId?: string;
  /** 403 whose body was not the API's JSON envelope (edge / proxy rejected the request). */
  blocked?: boolean;
}

export class ApiError extends Error {
  readonly kind: ApiErrorKind;
  readonly code?: string;
  readonly correlationId?: string;
  readonly blocked: boolean;

  constructor(
    message: string,
    readonly status?: number,
    readonly cause?: unknown,
    readonly fieldErrors: FieldErrors = {},
    meta: ApiErrorMeta = {},
  ) {
    super(message);
    this.name = 'ApiError';
    this.kind = meta.kind ?? 'unknown';
    this.code = meta.code;
    this.correlationId = meta.correlationId;
    this.blocked = meta.blocked ?? false;
  }
}

/** i18n keys (all under `errors.`) that the API client can resolve. */
export type ApiErrorMessageKey =
  | 'errors.badRequest'
  | 'errors.unauthenticated'
  | 'errors.sessionExpired'
  | 'errors.forbidden'
  | 'errors.requestBlocked'
  | 'errors.resourceNotFound'
  | 'errors.methodNotAllowed'
  | 'errors.conflict'
  | 'errors.payloadTooLarge'
  | 'errors.validation'
  | 'errors.tooManyRequests'
  | 'errors.server'
  | 'errors.serviceUnavailable'
  | 'errors.timeout'
  | 'errors.apiOffline'
  | 'errors.unexpectedResponse'
  | 'errors.unexpected';

export interface ParsedBody {
  /** True when the response declared a JSON content type AND the body parsed. */
  isJson: boolean;
  json?: unknown;
}

export interface HttpFailure {
  kind: ApiErrorKind;
  messageKey: ApiErrorMessageKey;
  /** Product copy sent by the API envelope; takes precedence over `messageKey` when present. */
  serverMessage?: string;
  fieldErrors: FieldErrors;
  code?: string;
  blocked: boolean;
}

export function parseFieldErrors(value: unknown): FieldErrors {
  if (!value || typeof value !== 'object') {
    return {};
  }

  const result: FieldErrors = {};
  for (const [field, messages] of Object.entries(value as Record<string, unknown>)) {
    if (Array.isArray(messages)) {
      result[field] = messages.filter((message): message is string => typeof message === 'string');
    } else if (typeof messages === 'string') {
      result[field] = [messages];
    }
  }

  return result;
}

function envelopeString(body: unknown, key: 'message' | 'code'): string | undefined {
  if (body && typeof body === 'object' && key in body) {
    const value = (body as Record<string, unknown>)[key];
    if (typeof value === 'string' && value.trim()) {
      return value;
    }
  }

  return undefined;
}

export function serverMessage(body: unknown): string | undefined {
  return envelopeString(body, 'message');
}

interface HeaderReader {
  get(name: string): string | null;
}

export function readCorrelationId(headers: HeaderReader): string | undefined {
  const value = headers.get('x-request-id') ?? headers.get('x-correlation-id');
  const trimmed = value?.trim();

  return trimmed ? trimmed : undefined;
}

/**
 * Classifies a non-2xx HTTP response. Any response here means the network worked, so the result
 * is never `network` / `errors.apiOffline`.
 */
export function classifyHttpFailure(status: number, body: ParsedBody): HttpFailure {
  const json = body.isJson ? body.json : undefined;
  const fieldErrors = parseFieldErrors(
    json && typeof json === 'object' ? (json as { errors?: unknown }).errors : undefined,
  );
  const envelopeMessage = serverMessage(json);
  const code = envelopeString(json, 'code');

  const failure = (
    messageKey: ApiErrorMessageKey,
    options: { trustServerMessage?: boolean; kind?: ApiErrorKind; blocked?: boolean } = {},
  ): HttpFailure => ({
    kind: options.kind ?? 'http',
    messageKey,
    serverMessage: options.trustServerMessage ? envelopeMessage : undefined,
    fieldErrors,
    code,
    blocked: options.blocked ?? false,
  });

  switch (status) {
    case 400:
      return failure('errors.badRequest', { trustServerMessage: true });
    case 401:
      return failure('errors.unauthenticated', { trustServerMessage: true });
    case 403:
      // A JSON body is the API's own authorization answer. Anything else (HTML, empty, text) was
      // produced by an edge / proxy in front of the API: the request never reached the app.
      return body.isJson
        ? failure('errors.forbidden', { trustServerMessage: true })
        : failure('errors.requestBlocked', { blocked: true });
    case 404:
      return failure('errors.resourceNotFound', { trustServerMessage: true });
    case 405:
      return failure('errors.methodNotAllowed');
    case 409:
      return failure('errors.conflict', { trustServerMessage: true });
    case 413:
      return failure('errors.payloadTooLarge');
    case 419:
      return failure('errors.sessionExpired');
    case 422: {
      const firstFieldMessage = Object.values(fieldErrors).flat()[0];
      return {
        ...failure('errors.validation', { kind: 'validation', trustServerMessage: true }),
        serverMessage: firstFieldMessage ?? envelopeMessage,
      };
    }
    case 429:
      return failure('errors.tooManyRequests');
    case 500:
      return failure('errors.server', { trustServerMessage: true });
    case 502:
      return failure('errors.server');
    case 503:
      return failure('errors.serviceUnavailable', { trustServerMessage: true });
    case 504:
      return failure('errors.timeout');
    default:
      return status >= 500
        ? failure('errors.server', { trustServerMessage: true })
        : failure('errors.unexpected', { trustServerMessage: true });
  }
}

export interface FetchFailure {
  kind: ApiErrorKind;
  messageKey: ApiErrorMessageKey;
}

function errorName(error: unknown): string | undefined {
  return error && typeof error === 'object' && 'name' in error
    ? String((error as { name?: unknown }).name)
    : undefined;
}

/**
 * Classifies an exception thrown by `fetch` itself (no HTTP response was produced).
 * Only a genuine transport failure (`TypeError: Failed to fetch` / `Network request failed`)
 * is `network` / offline; everything else is reported as what it is.
 */
export function classifyFetchFailure(error: unknown): FetchFailure {
  const name = errorName(error);

  if (name === 'TimeoutError') {
    return { kind: 'timeout', messageKey: 'errors.timeout' };
  }

  if (name === 'AbortError') {
    return { kind: 'aborted', messageKey: 'errors.unexpected' };
  }

  if (error instanceof TypeError) {
    return { kind: 'network', messageKey: 'errors.apiOffline' };
  }

  return { kind: 'unknown', messageKey: 'errors.unexpected' };
}
