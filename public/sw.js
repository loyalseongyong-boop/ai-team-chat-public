/*
 * AI 팀 단톡방 — 새 메시지 알림용 최소 Service Worker
 *
 * 모바일 크롬·안드로이드 크롬은 페이지에서 new Notification() 을 막고
 * ServiceWorkerRegistration.showNotification() 만 허용합니다.
 * 이 파일은 알림을 띄우는 것 자체는 페이지가 맡고, 알림을 눌렀을 때
 * 열려 있는 탭을 포커스하며 그 메시지로 이동시키는 일만 합니다.
 */
'use strict';

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('notificationclick', (event) => {
  const data = (event.notification && event.notification.data) || {};
  event.notification.close();

  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of windows) {
      if ('focus' in client) {
        await client.focus();
        client.postMessage({
          type: 'notification-click',
          id: data.id || null,
          channel: data.channel || '전체'
        });
        return;
      }
    }
    if (self.clients.openWindow) {
      const url = data.id
        ? `/?msg=${encodeURIComponent(data.id)}&ch=${encodeURIComponent(data.channel || '전체')}`
        : '/';
      await self.clients.openWindow(url);
    }
  })());
});
