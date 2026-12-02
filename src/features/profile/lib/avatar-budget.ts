/**
 * Pure avatar compression planner (no React Native imports, unit-testable with plain Node).
 *
 * The edge in front of the API can cap the whole request body (e.g. 8 KB). The multipart envelope
 * adds a little overhead on top of the JPEG, and we want headroom, so we aim well below the cap
 * (75% of it by default: ~6 KB for an 8 KB limit) and never exceed `cap - multipart overhead`.
 */

/** Boundary, part headers and CRLFs added by the multipart encoding of a single file field. */
export const MULTIPART_OVERHEAD_BYTES = 1536;

/** Fraction of the maximum request body the encoded file should aim for. */
export const TARGET_BODY_RATIO = 0.75;

/** Dimension used when no byte budget applies (matches `game.avatar.output_dimension`). */
export const DEFAULT_AVATAR_DIMENSION = 512;
export const DEFAULT_AVATAR_QUALITY = 0.85;

/** Below these the avatar is considered visibly degraded; we fail instead of going lower. */
export const MIN_AVATAR_DIMENSION = 96;
export const MIN_AVATAR_QUALITY = 0.5;

const QUALITY_STEPS = [DEFAULT_AVATAR_QUALITY, 0.7, MIN_AVATAR_QUALITY] as const;
const DIMENSION_STEPS = [DEFAULT_AVATAR_DIMENSION, 384, 256, 192, 128, MIN_AVATAR_DIMENSION] as const;

export type AvatarCompressionFailure = 'cannot_compress' | 'limit_too_small';

export class AvatarCompressionError extends Error {
  constructor(
    readonly reason: AvatarCompressionFailure,
    message: string,
  ) {
    super(message);
    this.name = 'AvatarCompressionError';
  }
}

export interface AvatarBudget {
  /** Stop iterating as soon as the JPEG is at or below this size. */
  targetBytes: number;
  /** Hard ceiling for the JPEG itself (request cap minus multipart overhead). */
  maxBytes: number;
}

export interface AvatarAttempt {
  dimension: number;
  quality: number;
}

export interface EncodedAvatar<T> {
  bytes: number;
  value: T;
  attempt: AvatarAttempt;
}

/** Parses an env / rules value expressed in KB. Returns null for missing or non-positive values. */
export function parsePositiveKb(raw: string | number | null | undefined): number | null {
  if (raw === null || raw === undefined || raw === '') {
    return null;
  }

  const value = typeof raw === 'number' ? raw : Number(String(raw).trim());

  return Number.isFinite(value) && value > 0 ? value : null;
}

export interface AvatarBudgetInput {
  /** Maximum size of the whole HTTP request body (edge limit), in KB. */
  maxRequestBodyKb?: number | null;
  /** Maximum size of the uploaded file itself (API validation, `game.avatar.max_upload_kb`), in KB. */
  maxUploadKb?: number | null;
}

/** Returns null when no limit is configured (keep the default single-pass encoding). */
export function resolveAvatarBudget(input: AvatarBudgetInput): AvatarBudget | null {
  const bodyKb = parsePositiveKb(input.maxRequestBodyKb);
  const uploadKb = parsePositiveKb(input.maxUploadKb);

  if (bodyKb === null && uploadKb === null) {
    return null;
  }

  let maxBytes = Number.POSITIVE_INFINITY;
  let targetBytes = Number.POSITIVE_INFINITY;

  if (bodyKb !== null) {
    const bodyBytes = Math.floor(bodyKb * 1024);
    maxBytes = Math.min(maxBytes, bodyBytes - MULTIPART_OVERHEAD_BYTES);
    targetBytes = Math.min(targetBytes, Math.floor(bodyBytes * TARGET_BODY_RATIO));
  }

  if (uploadKb !== null) {
    const uploadBytes = Math.floor(uploadKb * 1024);
    maxBytes = Math.min(maxBytes, uploadBytes);
    targetBytes = Math.min(targetBytes, uploadBytes);
  }

  return { maxBytes, targetBytes: Math.min(targetBytes, maxBytes) };
}

/**
 * Attempt ladder: for each dimension (largest first) try every JPEG quality (highest first), then
 * move to the next smaller dimension. Dimensions larger than the (square) source are skipped.
 */
export function buildAvatarAttempts(sourceSide: number, budget: AvatarBudget | null): AvatarAttempt[] {
  const largest = Math.min(Math.max(1, Math.floor(sourceSide)), DEFAULT_AVATAR_DIMENSION);

  if (!budget) {
    return [{ dimension: largest, quality: DEFAULT_AVATAR_QUALITY }];
  }

  const dimensions: number[] = DIMENSION_STEPS.filter((step) => step <= largest);
  if (dimensions.length === 0 || dimensions[0] < largest) {
    // Source is smaller than the ladder start (or between steps): begin at its own size.
    dimensions.unshift(largest);
  }

  const attempts: AvatarAttempt[] = [];
  for (const dimension of dimensions) {
    for (const quality of QUALITY_STEPS) {
      attempts.push({ dimension, quality });
    }
  }

  return attempts;
}

/** Decoded size of a base64 string, in bytes. */
export function base64ByteLength(base64: string): number {
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;

  return Math.floor((base64.length * 3) / 4) - padding;
}

/**
 * Iteratively encodes until the result fits the budget. `encode` performs one attempt and reports
 * the encoded size. Throws {@link AvatarCompressionError} when no acceptable attempt fits.
 */
export async function fitAvatarToBudget<T>(
  sourceSide: number,
  budget: AvatarBudget | null,
  encode: (attempt: AvatarAttempt) => Promise<{ bytes: number; value: T }>,
): Promise<EncodedAvatar<T>> {
  if (budget && budget.maxBytes <= 0) {
    throw new AvatarCompressionError(
      'limit_too_small',
      'Configured request body limit is smaller than the multipart overhead',
    );
  }

  let smallest: EncodedAvatar<T> | null = null;

  for (const attempt of buildAvatarAttempts(sourceSide, budget)) {
    const encoded = await encode(attempt);
    const candidate: EncodedAvatar<T> = { ...encoded, attempt };

    if (!budget || candidate.bytes <= budget.targetBytes) {
      return candidate;
    }

    if (smallest === null || candidate.bytes < smallest.bytes) {
      smallest = candidate;
    }
  }

  if (budget && smallest !== null && smallest.bytes <= budget.maxBytes) {
    return smallest;
  }

  throw new AvatarCompressionError(
    'cannot_compress',
    `Smallest acceptable encoding is ${smallest?.bytes ?? 'unknown'} bytes; limit is ${budget?.maxBytes ?? 'unknown'} bytes`,
  );
}
