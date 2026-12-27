self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

const notificationCatalog = {
  messages: {
    'main-completed': '본문 생성이 완료됐어요.',
    'translation-completed': '번역이 완료됐어요.',
    'request-translated': '새로운 장면을 한국어로 읽을 준비가 됐어요.',
    'auto-translation-failed': '원문은 저장됐지만 번역에 실패했어요. 앱에서 다시 시도할 수 있어요.',
    'auto-translation-interrupted':
      '원문은 저장됐지만 번역이 중단됐어요. 앱에서 상태를 확인하고 다시 시도해 주세요.',
    'illustration-completed': '삽화 생성이 완료됐어요.',
    'task-failed': '확인이 필요한 작업이 있어요. 앱에서 상태를 확인해 주세요.',
    test: '이 기기의 테스트 알림이에요.',
  },
  headings: {
    'main-completed': '본문 완성',
    'request-translated': '번역까지 완성',
    'translation-completed': '번역 완성',
    'auto-translation-failed': '번역 확인 필요',
    'auto-translation-interrupted': '번역 확인 필요',
    'illustration-completed': '삽화 완성',
    'task-failed': '작업 확인 필요',
    test: '테스트 알림',
  },
  fallbackBody: '작업실에서 작업 상태를 확인해 주세요.',
  fallbackHeading: '작업 알림',
};
const identifier = (value) => typeof value === 'string' && value.length > 0 && value.length <= 120;
function targetOf(value) {
  if (!value || typeof value !== 'object' || !identifier(value.chatId)) return null;
  // v1 outbox rows include a mode even for failures. Notifications already
  // shown by a previous worker only carry the target, without the event kind.
  const translated =
    value.kind === undefined
      ? value.representation === 'translation'
      : value.kind === 'translation-completed' || value.kind === 'request-translated';
  return {
    chatId: value.chatId,
    sourceId: identifier(value.sourceId) ? value.sourceId : null,
    ...(translated ? { representation: 'translation' } : {}),
  };
}
self.addEventListener('push', (event) => {
  let payload;
  try {
    payload = event.data?.json();
  } catch {}
  event.waitUntil(
    (async () => {
      const catalog = notificationCatalog;
      const messages = catalog.messages;
      const valid = payload?.version === 1 && Object.hasOwn(messages, payload.kind);
      const body = valid ? messages[payload.kind] : catalog.fallbackBody;
      const label = valid && typeof payload.title === 'string' ? payload.title.slice(0, 64) : '';
      const heading = catalog.headings;
      const caption = valid ? heading[payload.kind] : catalog.fallbackHeading;
      await self.registration.showNotification(
        label ? `${label}: ${caption}` : `Uimori: ${caption}`,
        {
          body,
          icon: '/icons/app-192.png',
          tag:
            valid && typeof payload.tag === 'string' && payload.tag.length <= 100
              ? payload.tag
              : 'uimori-status',
          data: valid ? targetOf(payload) : null,
        }
      );
    })()
  );
});
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = targetOf(event.notification.data);
  const url = new URL('/', self.location.origin);
  if (target) {
    url.searchParams.set('chat', target.chatId);
    if (target.sourceId) {
      url.searchParams.set('source', target.sourceId);
      if (target.representation) url.searchParams.set('mode', target.representation);
    }
  }
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      const candidates = windows.filter(
        (client) => new URL(client.url).origin === self.location.origin
      );
      const existing = candidates.find((client) => client.focused) ?? candidates[0];
      if (existing) {
        if (target) existing.postMessage({ type: 'uimori:notification-open', payload: target });
        await existing.focus();
      } else await self.clients.openWindow(url.href);
    })()
  );
});
