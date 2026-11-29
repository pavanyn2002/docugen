import { describe, expect, it } from 'vitest';
import { assertSomethingWasProduced } from '../src/commands/inference-policy.js';

describe('assertSomethingWasProduced', () => {
  it('passes when nothing was attempted', () => {
    expect(() => assertSomethingWasProduced({ produced: 0, failures: [], noun: 'surface' })).not.toThrow();
  });

  it('passes when something new was written, even if other items failed', () => {
    expect(() =>
      assertSomethingWasProduced({ produced: 1, failures: [{ reason: 'timed out' }], noun: 'surface' }),
    ).not.toThrow();
  });

  it('fails when every attempted item failed, naming the unit of work and a reason', () => {
    expect(() =>
      assertSomethingWasProduced({
        produced: 0,
        failures: [{ reason: 'Cursor Agent failed: Workspace Trust Required' }, { reason: 'other' }],
        noun: 'unit',
      }),
    ).toThrowError(
      expect.objectContaining({
        code: 'inference-failed',
        message: expect.stringMatching(/Every unit this run attempted failed.*Workspace Trust Required/),
      }),
    );
  });

  it('does not blame the backend alone, since the checks can reject healthy output', () => {
    try {
      assertSomethingWasProduced({ produced: 0, failures: [{ reason: 'No statement confirmed' }], noun: 'surface' });
      expect.unreachable('should have thrown');
    } catch (error) {
      expect((error as { remedy: string }).remedy).toContain('statement checks rejected');
    }
  });
});
