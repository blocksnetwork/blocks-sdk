import { describe, expect, it } from 'vitest';
import { isRetriablePublishError } from '../src/runtime/sessions/publish-retry.js';

const pubnubError = (statusCode: number, category: string) =>
  Object.assign(new Error(category), { status: { statusCode, category, errorData: {} } });

describe('isRetriablePublishError', () => {
  it.each([
    ['a network failure', pubnubError(0, 'PNNetworkIssuesCategory'), true],
    ['a timeout', pubnubError(0, 'PNTimeoutCategory'), true],
    ['429', pubnubError(429, 'PNUnknownCategory'), true],
    ['500', pubnubError(500, 'PNServerErrorCategory'), true],
    ['503', pubnubError(503, 'PNServerErrorCategory'), true],
    ['400', pubnubError(400, 'PNBadRequestCategory'), false],
    ['403, a PAM or policy refusal', pubnubError(403, 'PNAccessDeniedCategory'), false],
    ['413', pubnubError(413, 'PNBadRequestCategory'), false],
    ['a cancel', pubnubError(0, 'PNCancelledCategory'), false],
    ['an unknown failure with no status code', pubnubError(0, 'PNUnknownCategory'), false],
    ['an error that is not PubNub’s', new Error('session no longer open'), false],
    ['a thrown non-error', 'boom', false],
  ])('%s', (_name, err, retriable) => {
    expect(isRetriablePublishError(err)).toBe(retriable);
  });
});
