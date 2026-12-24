import {
  EmbeddingVectorValidationError,
  normalizeEmbeddingVector,
  validateEmbeddingVector,
} from './embedding-vector';

describe('validateEmbeddingVector', () => {
  it('accepts a finite, nonzero vector with exact dimensions', () => {
    const vector = [0.25, -0.5];
    expect(validateEmbeddingVector(vector, 2)).toBe(vector);
  });

  const invalidVectors: Array<[string, unknown]> = [
    ['zero norm', [0, 0]],
    ['NaN', [Number.NaN, 1]],
    ['Infinity', [Number.POSITIVE_INFINITY, 1]],
    ['negative Infinity', [Number.NEGATIVE_INFINITY, 1]],
    ['float32 underflow', [1e-50, 0]],
    ['float32 overflow', [1e100, 0]],
    ['wrong dimensions', [1]],
    ['string element', ['1', 1]],
    ['null element', [null, 1]],
    ['sparse element', new Array(2)],
    ['non-array vector', { 0: 1, 1: 2, length: 2 }],
  ];

  it.each(invalidVectors)('rejects %s', (_label, vector) => {
    let caught: unknown;
    try {
      validateEmbeddingVector(vector, 2);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(EmbeddingVectorValidationError);
  });
});

describe('normalizeEmbeddingVector', () => {
  it('leaves one-hot vectors unchanged', () => {
    expect(normalizeEmbeddingVector([1, 0], 2)).toEqual([1, 0]);
  });

  it('returns the validated float32 representation of ordinary vectors', () => {
    const normalized = normalizeEmbeddingVector([0.1, 0.2], 2);
    expect(normalized).toEqual([Math.fround(0.1), Math.fround(0.2)]);
  });

  it.each([
    ['large', [3.4e38, 3.4e38]],
    ['small', [1e-30, 0]],
  ])('normalizes %s float32-representable vectors', (_label, vector) => {
    const normalized = normalizeEmbeddingVector(vector, 2);
    const norm = Math.hypot(...normalized);
    expect(normalized.every((value) => Number.isFinite(value))).toBe(true);
    expect(norm).toBeCloseTo(1, 6);
  });

  it.each([
    ['underflow', [1e-50, 0]],
    ['overflow', [1e100, 0]],
  ])('rejects float32 %s before normalizing', (_label, vector) => {
    expect(() => normalizeEmbeddingVector(vector, 2)).toThrow(
      EmbeddingVectorValidationError,
    );
  });
});
