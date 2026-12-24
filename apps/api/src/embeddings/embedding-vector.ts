export class EmbeddingVectorValidationError extends Error {
  constructor() {
    super('embedding provider returned malformed vectors');
    this.name = 'EmbeddingVectorValidationError';
  }
}

const MIN_DIRECT_COMPONENT_MAGNITUDE = 1e-10;
const MAX_DIRECT_COMPONENT_MAGNITUDE = 1e10;

export function validateEmbeddingVector(
  vector: unknown,
  dimensions: number,
): number[] {
  if (!Array.isArray(vector) || vector.length !== dimensions) {
    throw new EmbeddingVectorValidationError();
  }

  let norm = 0;
  for (let index = 0; index < vector.length; index += 1) {
    const value: unknown = vector[index];
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new EmbeddingVectorValidationError();
    }
    const rounded = Math.fround(value);
    if (!Number.isFinite(rounded)) {
      throw new EmbeddingVectorValidationError();
    }
    norm = Math.hypot(norm, rounded);
  }
  if (norm === 0 || !Number.isFinite(norm)) {
    throw new EmbeddingVectorValidationError();
  }

  return vector as number[];
}

export function normalizeEmbeddingVector(
  vector: unknown,
  dimensions: number,
): number[] {
  const valid = validateEmbeddingVector(vector, dimensions);
  const roundedVector = valid.map((value) => Math.fround(value));
  let norm = 0;
  let maxMagnitude = 0;
  for (const value of roundedVector) {
    norm = Math.hypot(norm, value);
    maxMagnitude = Math.max(maxMagnitude, Math.abs(value));
  }
  if (
    maxMagnitude >= MIN_DIRECT_COMPONENT_MAGNITUDE &&
    maxMagnitude <= MAX_DIRECT_COMPONENT_MAGNITUDE
  ) {
    return validateEmbeddingVector(roundedVector, dimensions);
  }

  const normalized = roundedVector.map((value) => Math.fround(value / norm));
  return validateEmbeddingVector(normalized, dimensions);
}
