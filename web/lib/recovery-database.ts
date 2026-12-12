import { UiError } from './ui-error.js';
let database: Promise<IDBDatabase> | undefined;

export function openRecoveryDatabase(): Promise<IDBDatabase> {
  database ??= new Promise((resolve, reject) => {
    const request = indexedDB.open('uimori-editor-recovery', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('buffers');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => {
      database = undefined;
      reject(request.error);
    };
    request.onblocked = () => {
      database = undefined;
      reject(new UiError('복구 저장소를 열지 못했어요.'));
    };
  });
  return database;
}
