import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('database triggers and generated columns contract', () => {
  it('keeps docs/contracts/database-triggers.md synchronized with SQL migrations', () => {
    const scriptPath = resolve(process.cwd(), '../../scripts/check-db-triggers-contract.mjs');
    const output = execFileSync(process.execPath, [scriptPath], { encoding: 'utf8' });
    expect(output).toContain('DB triggers contract verified:');
  });
});
