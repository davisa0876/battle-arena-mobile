import i18n, { normalizeLanguage } from '@/src/i18n';

import {
  ApiError,
  classifyFetchFailure,
  classifyHttpFailure,
  readCorrelationId,
  type ParsedBody,
} from './api-error';

export { ApiError } from './api-error';
export type { ApiErrorKind, FieldErrors } from './api-error';

const API_BASE_URL = process.env.EXPO_PUBLIC_API_BASE_URL?.replace(/\/+$/, '');

export interface RequestOptions {
  signal?: AbortSignal;
  /** Do not attach the bearer token (login, register, password recovery). */
  skipAuth?: boolean;
}

type TokenGetter = () => Promise<string | null>;
type UnauthorizedHandler = () => void;

let tokenGetter: TokenGetter = async () => null;
let unauthorizedHandler: UnauthorizedHandler | null = null;

/** Registered by the auth feature; reads the bearer token from expo-secure-store. */
export function setAccessTokenGetter(getter: TokenGetter): void {
  tokenGetter = getter;
}

/** Registered by the auth feature; called when an authenticated request returns 401. */
export function setUnauthorizedHandler(handler: UnauthorizedHandler | null): void {
  unauthorizedHandler = handler;
}

function acceptLanguage(): string {
  return normalizeLanguage(i18n.resolvedLanguage ?? i18n.language);
}

interface ReadBody extends ParsedBody {
  /** No bytes in the body (e.g. 204). */
  empty: boolean;
  /** Content type claimed JSON but the payload could not be parsed. */
  invalidJson: boolean;
}

async function readBody(response: Response): Promise<ReadBody> {
  let text = '';
  try {
    text = await response.text();
  } catch {
    // Body stream failed after headers arrived: still an HTTP answer, not "offline".
    return { isJson: false, empty: true, invalidJson: false };
  }

  if (!text.trim()) {
    return { isJson: false, empty: true, invalidJson: false };
  }

  const contentType = response.headers.get('content-type') ?? '';
  if (!contentType.toLowerCase().includes('json')) {
    return { isJson: false, empty: false, invalidJson: false };
  }

  try {
    return { isJson: true, json: JSON.parse(text), empty: false, invalidJson: false };
  } catch {
    return { isJson: false, empty: false, invalidJson: true };
  }
}

function toHttpApiError(response: Response, body: ReadBody): ApiError {
  const failure = classifyHttpFailure(response.status, body);

  return new ApiError(
    failure.serverMessage ?? i18n.t(failure.messageKey),
    response.status,
    undefined,
    failure.fieldErrors,
    {
      kind: failure.kind,
      code: failure.code,
      blocked: failure.blocked,
      correlationId: readCorrelationId(response.headers),
    },
  );
}

async function request<T>(
  path: string,
  method: string,
  body: unknown,
  options: RequestOptions = {},
): Promise<T> {
  if (!API_BASE_URL) {
    throw new ApiError(
      i18n.t('errors.unexpected'),
      undefined,
      new Error('EXPO_PUBLIC_API_BASE_URL is not configured'),
      {},
      { kind: 'unknown' },
    );
  }

  const headers: Record<string, string> = {
    Accept: 'application/json',
    'Accept-Language': acceptLanguage(),
  };

  let token: string | null = null;
  if (!options.skipAuth) {
    token = await tokenGetter();
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
  }

  let payload: BodyInit | undefined;
  if (body instanceof FormData) {
    // Let fetch set the multipart boundary.
    payload = body;
  } else if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }

  let response: Response;
  try {
    response = await fetch(`${API_BASE_URL}${path}`, {
      method,
      headers,
      body: payload,
      signal: options.signal,
    });
  } catch (error) {
    if (options.signal?.aborted) {
      throw error;
    }

    // Only a real transport failure (TypeError) is "offline"; see classifyFetchFailure.
    const failure = classifyFetchFailure(error);
    throw new ApiError(i18n.t(failure.messageKey), undefined, error, {}, { kind: failure.kind });
  }

  const parsed = await readBody(response);

  if (!response.ok) {
    if (response.status === 401 && token) {
      unauthorizedHandler?.();
    }

    throw toHttpApiError(response, parsed);
  }

  if (response.status === 204 || response.status === 205 || parsed.empty) {
    return undefined as T;
  }

  if (!parsed.isJson) {
    // 2xx but HTML / text / malformed JSON (captive portal, proxy error page, truncated body).
    throw new ApiError(
      i18n.t('errors.unexpectedResponse'),
      response.status,
      new Error(parsed.invalidJson ? 'Response body is not valid JSON' : 'Response body is not JSON'),
      {},
      { kind: 'invalid_response', correlationId: readCorrelationId(response.headers) },
    );
  }

  return parsed.json as T;
}
export const apiClient = {
  get<T>(path: string, signal?: AbortSignal, options: Omit<RequestOptions, 'signal'> = {}): Promise<T> {
    return request<T>(path, 'GET', undefined, { ...options, signal });
  },
  post<T>(path: string, body?: unknown, options?: RequestOptions): Promise<T> {
    return request<T>(path, 'POST', body ?? {}, options);
  },
  patch<T>(path: string, body?: unknown, options?: RequestOptions): Promise<T> {
    return request<T>(path, 'PATCH', body ?? {}, options);
  },
  put<T>(path: string, body?: unknown, options?: RequestOptions): Promise<T> {
    return request<T>(path, 'PUT', body ?? {}, options);
  },
  delete<T>(path: string, options?: RequestOptions): Promise<T> {
    return request<T>(path, 'DELETE', undefined, options);
  },
  /** Multipart upload; `body` must be a FormData instance. */
  postForm<T>(path: string, body: FormData, options?: RequestOptions): Promise<T> {
    return request<T>(path, 'POST', body, options);
  },
};

/**
 * Builds an absolute URL for API-served assets (e.g. avatars). The API already returns absolute
 * URLs, but the host may be `localhost` from the server's point of view, so rebase onto the
 * configured API base URL when needed.
 */
export function resolveApiUrl(url: string | null | undefined): string | null {
  if (!url) {
    return null;
  }

  if (!API_BASE_URL) {
    return url;
  }

  if (url.startsWith('/')) {
    return `${API_BASE_URL}${url}`;
  }

  try {
    const parsed = new URL(url);
    return `${API_BASE_URL}${parsed.pathname}${parsed.search}`;
  } catch {
    return url;
  }
}

