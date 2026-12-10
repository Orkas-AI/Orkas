import { describe, expect, it } from 'vitest';
import {
  forgetWebAssistNetworkActivity,
  noteWebAssistRequestEnd,
  noteWebAssistRequestStart,
  webAssistNetworkActivity,
} from '../../../src/main/features/web_assist_network_activity';

describe('task browser network activity', () => {
  it('counts open HTTP(S) requests per page and when activity last changed', () => {
    const page = 9_001;
    forgetWebAssistNetworkActivity(page);
    expect(webAssistNetworkActivity(page)).toEqual({ inflight: 0, lastAt: 0 });
    noteWebAssistRequestStart({ id: 1, webContentsId: page, url: 'https://shop.example/api', resourceType: 'xhr' }, 1_000);
    // A redirect hop reports the same request again; it stays one request.
    noteWebAssistRequestStart({ id: 1, webContentsId: page, url: 'https://shop.example/api2', resourceType: 'xhr' }, 1_100);
    noteWebAssistRequestStart({ id: 2, webContentsId: page, url: 'http://127.0.0.1:5173/app.js', resourceType: 'script' }, 1_200);
    expect(webAssistNetworkActivity(page)).toEqual({ inflight: 2, lastAt: 1_200 });
    noteWebAssistRequestEnd({ id: 1, webContentsId: page, url: 'https://shop.example/api2', resourceType: 'xhr' }, 2_000);
    noteWebAssistRequestEnd({ id: 2, webContentsId: page, url: 'http://127.0.0.1:5173/app.js', resourceType: 'script' }, 2_500);
    expect(webAssistNetworkActivity(page)).toEqual({ inflight: 0, lastAt: 2_500 });
    // Another page's requests are its own.
    expect(webAssistNetworkActivity(page + 1)).toEqual({ inflight: 0, lastAt: 0 });
    forgetWebAssistNetworkActivity(page);
  });

  it('ignores sockets that stay open by design, other schemes and unowned requests', () => {
    const page = 9_002;
    forgetWebAssistNetworkActivity(page);
    noteWebAssistRequestStart({ id: 1, webContentsId: page, url: 'wss://shop.example/live', resourceType: 'webSocket' }, 1_000);
    noteWebAssistRequestStart({ id: 2, webContentsId: page, url: 'https://shop.example/ws', resourceType: 'webSocket' }, 1_000);
    noteWebAssistRequestStart({ id: 3, webContentsId: page, url: 'data:text/plain,x', resourceType: 'other' }, 1_000);
    noteWebAssistRequestStart({ id: 4, url: 'https://shop.example/sw', resourceType: 'xhr' }, 1_000);
    expect(webAssistNetworkActivity(page)).toEqual({ inflight: 0, lastAt: 0 });
    // An end without a start changes nothing.
    noteWebAssistRequestEnd({ id: 9, webContentsId: page, url: 'https://shop.example/x', resourceType: 'xhr' }, 5_000);
    expect(webAssistNetworkActivity(page)).toEqual({ inflight: 0, lastAt: 0 });
  });
});
