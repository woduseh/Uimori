import { HttpError } from '../request-validation.js';
import { AppError } from '../app-errors.js';
import type { Connection, ModelRef, ModelPreset } from '../../core/product.js';
import type { ProductStore } from '../library/product-store.js';

export function assertModelSelection(
  store: ProductStore,
  next: ModelRef | null,
  previous: ModelRef | null = null
): void {
  if (!next || previous?.id === next.id) return;
  let latest: ModelPreset;
  let connection: Connection;
  try {
    latest = store.available<ModelPreset>('model', next.id);
    connection = store.available<Connection>('connection', latest.connectionId);
  } catch (error) {
    if (error instanceof HttpError && error.statusCode === 404)
      throw new AppError(400, 'MODEL_SELECTION_UNAVAILABLE');
    throw error;
  }
  if (latest.enabled === false || !connection.enabled)
    throw new AppError(400, 'MODEL_SELECTION_UNAVAILABLE');
}
