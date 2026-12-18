import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { ERROR_CODES } from './errors';
import {
  AnnotationSchema,
  CreateAiJobInput,
  ReadingAnswerSchema,
  ReadingContextSchema,
  ReadingDocumentSchema,
  ReadingResultSchema,
  SourceAnchorSchema,
} from './schemas';
import * as states from './states';

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const canonical = JSON.parse(readFileSync(join(packageRoot, 'contracts/canonical.json'), 'utf8'));
const readingFixtures = JSON.parse(readFileSync(join(packageRoot, 'contracts/fixtures/reading-contract.json'), 'utf8'));

describe('cross-language canonical contracts parity (TS side)', () => {
  it('matches all canonical enums in canonical.json', () => {
    for (const [name, expected] of Object.entries(canonical.enums)) {
      expect((states as Record<string, unknown>)[name]).toEqual(expected);
    }
  });

  it('matches canonical ERROR_CODES and publicReportTypes', () => {
    expect(Object.keys(ERROR_CODES).sort()).toEqual([...canonical.errorCodes].sort());
    expect(Object.values(ERROR_CODES).sort()).toEqual([...canonical.errorCodes].sort());

    const reportTypeSchema = CreateAiJobInput.shape.reportType._def.innerType;
    expect([...reportTypeSchema.options].sort()).toEqual([...canonical.publicReportTypes].sort());
  });

  it('validates reading-contract.json fixtures against shared Zod schemas', () => {
    const schemas = {
      SourceAnchor: SourceAnchorSchema,
      ReadingDocument: ReadingDocumentSchema,
      ReadingContext: ReadingContextSchema,
      Annotation: AnnotationSchema,
      ReadingAnswer: ReadingAnswerSchema,
      ReadingResult: ReadingResultSchema,
    } as const;

    for (const [name, schema] of Object.entries(schemas)) {
      const suite = readingFixtures[name];
      for (const payload of suite.valid) {
        expect(() => schema.parse(payload)).not.toThrow();
      }
      for (const payload of suite.invalid) {
        expect(() => schema.parse(payload)).toThrow();
      }
    }
  });
});
