import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  AvatarCompressionError,
  MULTIPART_OVERHEAD_BYTES,
  base64ByteLength,
  buildAvatarAttempts,
  fitAvatarToBudget,
  parsePositiveKb,
  resolveAvatarBudget,
} from './avatar-budget';

describe('parsePositiveKb', () => {
  it('accepts positive numbers/strings and rejects the rest', () => {
    assert.equal(parsePositiveKb('8'), 8);
    assert.equal(parsePositiveKb(' 8.5 '), 8.5);
    assert.equal(parsePositiveKb(undefined), null);
    assert.equal(parsePositiveKb(''), null);
    assert.equal(parsePositiveKb('abc'), null);
    assert.equal(parsePositiveKb('0'), null);
    assert.equal(parsePositiveKb(-1), null);
  });
});

describe('resolveAvatarBudget', () => {
  it('returns null without any configured limit', () => {
    assert.equal(resolveAvatarBudget({}), null);
  });

  it('targets ~6KB with a 1.5KB multipart reserve for an 8KB request cap', () => {
    const budget = resolveAvatarBudget({ maxRequestBodyKb: 8 });

    assert.deepEqual(budget, {
      targetBytes: 6 * 1024,
      maxBytes: 8 * 1024 - MULTIPART_OVERHEAD_BYTES,
    });
  });

  it('also honours the API file-size cap', () => {
    assert.deepEqual(resolveAvatarBudget({ maxRequestBodyKb: 8, maxUploadKb: 4 }), {
      targetBytes: 4 * 1024,
      maxBytes: 4 * 1024,
    });
    assert.deepEqual(resolveAvatarBudget({ maxUploadKb: 2048 }), {
      targetBytes: 2048 * 1024,
      maxBytes: 2048 * 1024,
    });
  });
});

describe('buildAvatarAttempts', () => {
  it('uses a single 512px pass when there is no budget', () => {
    assert.deepEqual(buildAvatarAttempts(3000, null), [{ dimension: 512, quality: 0.85 }]);
  });

  it('tries every quality before dropping to a smaller dimension', () => {
    const attempts = buildAvatarAttempts(2000, { targetBytes: 1, maxBytes: 1 });

    assert.deepEqual(attempts.slice(0, 4), [
      { dimension: 512, quality: 0.85 },
      { dimension: 512, quality: 0.7 },
      { dimension: 512, quality: 0.5 },
      { dimension: 384, quality: 0.85 },
    ]);
    assert.equal(attempts.at(-1)?.dimension, 96);
  });

  it('never upscales a small source', () => {
    const attempts = buildAvatarAttempts(300, { targetBytes: 1, maxBytes: 1 });

    assert.equal(attempts[0].dimension, 300);
    assert.ok(attempts.every((attempt) => attempt.dimension <= 300));
  });
});

describe('fitAvatarToBudget', () => {
  const budget = { targetBytes: 6144, maxBytes: 6656 };
  const sizeFor = (dimension: number, quality: number) => Math.round(dimension * dimension * quality * 0.1);

  it('stops at the first attempt within target', async () => {
    const calls: number[] = [];
    const result = await fitAvatarToBudget(1024, budget, async ({ dimension, quality }) => {
      calls.push(dimension);
      return { bytes: sizeFor(dimension, quality), value: `${dimension}@${quality}` };
    });

    assert.ok(result.bytes <= budget.targetBytes);
    assert.ok(calls.length > 1, 'should iterate beyond the first attempt');
    assert.equal(result.value, `${result.attempt.dimension}@${result.attempt.quality}`);
  });

  it('accepts the smallest result between target and hard ceiling', async () => {
    const result = await fitAvatarToBudget(1024, budget, async () => ({ bytes: 6500, value: 'ok' }));

    assert.equal(result.bytes, 6500);
  });

  it('throws cannot_compress when nothing fits', async () => {
    await assert.rejects(
      fitAvatarToBudget(1024, budget, async () => ({ bytes: 20_000, value: 'big' })),
      (error: unknown) => error instanceof AvatarCompressionError && error.reason === 'cannot_compress',
    );
  });

  it('throws limit_too_small when the cap cannot even hold the multipart envelope', async () => {
    const tiny = resolveAvatarBudget({ maxRequestBodyKb: 1 });

    await assert.rejects(
      fitAvatarToBudget(1024, tiny, async () => ({ bytes: 1, value: 'x' })),
      (error: unknown) => error instanceof AvatarCompressionError && error.reason === 'limit_too_small',
    );
  });

  it('encodes exactly once without a budget', async () => {
    let calls = 0;
    await fitAvatarToBudget(1024, null, async () => {
      calls += 1;
      return { bytes: 0, value: 'x' };
    });

    assert.equal(calls, 1);
  });
});

describe('base64ByteLength', () => {
  it('computes decoded size including padding', () => {
    assert.equal(base64ByteLength(Buffer.from('abc').toString('base64')), 3);
    assert.equal(base64ByteLength(Buffer.from('abcd').toString('base64')), 4);
    assert.equal(base64ByteLength(Buffer.from('abcde').toString('base64')), 5);
  });
});
