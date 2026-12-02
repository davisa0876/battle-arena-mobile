import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  ApiError,
  classifyFetchFailure,
  classifyHttpFailure,
  readCorrelationId,
  type ParsedBody,
} from './api-error';

const json = (value: unknown): ParsedBody => ({ isJson: true, json: value });
const notJson: ParsedBody = { isJson: false };

describe('classifyFetchFailure', () => {
  it('treats TypeError (Failed to fetch / Network request failed) as network/offline', () => {
    assert.deepEqual(classifyFetchFailure(new TypeError('Network request failed')), {
      kind: 'network',
      messageKey: 'errors.apiOffline',
    });
  });

  it('never reports non-TypeError failures as offline', () => {
    assert.equal(classifyFetchFailure(new Error('boom')).kind, 'unknown');
    assert.notEqual(classifyFetchFailure(new SyntaxError('Unexpected token <')).messageKey, 'errors.apiOffline');
  });

  it('maps TimeoutError and AbortError', () => {
    const timeout = Object.assign(new Error('t'), { name: 'TimeoutError' });
    const abort = Object.assign(new Error('a'), { name: 'AbortError' });

    assert.equal(classifyFetchFailure(timeout).kind, 'timeout');
    assert.equal(classifyFetchFailure(abort).kind, 'aborted');
  });
});

describe('classifyHttpFailure', () => {
  const cases: [number, string][] = [
    [400, 'errors.badRequest'],
    [401, 'errors.unauthenticated'],
    [404, 'errors.resourceNotFound'],
    [405, 'errors.methodNotAllowed'],
    [409, 'errors.conflict'],
    [413, 'errors.payloadTooLarge'],
    [419, 'errors.sessionExpired'],
    [422, 'errors.validation'],
    [429, 'errors.tooManyRequests'],
    [500, 'errors.server'],
    [502, 'errors.server'],
    [503, 'errors.serviceUnavailable'],
    [504, 'errors.timeout'],
  ];

  for (const [status, key] of cases) {
    it(`maps ${status} to ${key} and never to offline/network`, () => {
      const failure = classifyHttpFailure(status, notJson);

      assert.equal(failure.messageKey, key);
      assert.notEqual(failure.kind, 'network');
      assert.notEqual(failure.messageKey, 'errors.apiOffline');
    });
  }

  it('403 with a non-JSON body is request-blocked (no WAF naming)', () => {
    const failure = classifyHttpFailure(403, notJson);

    assert.equal(failure.messageKey, 'errors.requestBlocked');
    assert.equal(failure.blocked, true);
    assert.equal(failure.serverMessage, undefined);
  });

  it('403 with JSON is a plain forbidden and keeps the server copy', () => {
    const failure = classifyHttpFailure(403, json({ message: 'Nope.' }));

    assert.equal(failure.messageKey, 'errors.forbidden');
    assert.equal(failure.blocked, false);
    assert.equal(failure.serverMessage, 'Nope.');
  });

  it('422 returns validation kind with field errors and first field message', () => {
    const failure = classifyHttpFailure(
      422,
      json({ message: 'Invalid.', code: 'VALIDATION', errors: { avatar: ['Too big.'], handle: 'Taken.' } }),
    );

    assert.equal(failure.kind, 'validation');
    assert.deepEqual(failure.fieldErrors, { avatar: ['Too big.'], handle: ['Taken.'] });
    assert.equal(failure.serverMessage, 'Too big.');
    assert.equal(failure.code, 'VALIDATION');
  });

  it('ignores gateway bodies for 413/502/504 but trusts the API envelope on 500', () => {
    assert.equal(classifyHttpFailure(413, json({ message: 'x' })).serverMessage, undefined);
    assert.equal(classifyHttpFailure(502, json({ message: 'x' })).serverMessage, undefined);
    assert.equal(classifyHttpFailure(504, json({ message: 'x' })).serverMessage, undefined);
    assert.equal(classifyHttpFailure(500, json({ message: 'Oops.' })).serverMessage, 'Oops.');
  });

  it('falls back sensibly for unlisted statuses', () => {
    assert.equal(classifyHttpFailure(418, notJson).messageKey, 'errors.unexpected');
    assert.equal(classifyHttpFailure(507, notJson).messageKey, 'errors.server');
  });
});

describe('readCorrelationId', () => {
  const headers = (values: Record<string, string>) => ({
    get: (name: string) => values[name.toLowerCase()] ?? null,
  });

  it('prefers x-request-id and falls back to x-correlation-id', () => {
    assert.equal(readCorrelationId(headers({ 'x-request-id': 'req-1', 'x-correlation-id': 'cor-1' })), 'req-1');
    assert.equal(readCorrelationId(headers({ 'x-correlation-id': 'cor-1' })), 'cor-1');
    assert.equal(readCorrelationId(headers({})), undefined);
  });
});

describe('ApiError', () => {
  it('keeps existing positional constructor compatible and exposes metadata', () => {
    const plain = new ApiError('x');
    assert.equal(plain.kind, 'unknown');
    assert.equal(plain.blocked, false);

    const rich = new ApiError('y', 413, undefined, { a: ['b'] }, { kind: 'http', correlationId: 'abc', code: 'C' });
    assert.equal(rich.status, 413);
    assert.equal(rich.kind, 'http');
    assert.equal(rich.correlationId, 'abc');
    assert.equal(rich.code, 'C');
    assert.deepEqual(rich.fieldErrors, { a: ['b'] });
  });
});
