import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import toast from 'react-hot-toast';
import { resolveSandboxClient, resolveSandboxWs } from '@/lib/api';
import { logger } from '@/utils/logger';
import type { BrowserClientMessage, CookiesRequest } from './browserInput';
import {
  browserReducer,
  INITIAL_BROWSER_STATE,
  type BrowserServerMessage,
  type CookiesResultMessage,
} from './browserReducer';

interface PendingCookies {
  id: string;
  resolve: (result: CookiesResultMessage) => void;
  reject: (error: Error) => void;
}

export function useBrowserSocket(
  sandboxId: string,
  onFrame: (frame: Blob, isCurrent: () => boolean) => Promise<void>,
  enabled: boolean,
) {
  const [state, dispatch] = useReducer(browserReducer, INITIAL_BROWSER_STATE);
  const [connectAttempt, setConnectAttempt] = useState(0);
  const wsRef = useRef<WebSocket | null>(null);
  const pendingCookiesRef = useRef<PendingCookies | null>(null);
  const onFrameRef = useRef(onFrame);
  onFrameRef.current = onFrame;

  useEffect(() => {
    dispatch({ type: 'connect' });
    if (!enabled) return;

    let baseUrl: string;
    try {
      baseUrl = resolveSandboxWs(sandboxId);
    } catch (error) {
      logger.error('Browser machine unavailable', 'useBrowserSocket', error);
      dispatch({ type: 'fail', reason: 'disconnected' });
      return;
    }

    let cancelled = false;
    let teardown: (() => void) | null = null;

    const endPendingCookies = () => {
      pendingCookiesRef.current?.reject(new Error('Browser connection lost'));
      pendingCookiesRef.current = null;
    };

    const connect = (token: string) => {
      const ws = new WebSocket(`${baseUrl}/${sandboxId}/browser`);
      wsRef.current = ws;
      const frames: Blob[] = [];
      let decoding = false;
      const isCurrent = () => ws.readyState === WebSocket.OPEN;

      // Serial so acks leave in arrival order; a frame with a newer one queued is acked undrawn.
      const pumpFrames = async () => {
        decoding = true;
        try {
          while (isCurrent() && frames.length > 0) {
            const frame = frames.shift()!;
            if (frames.length === 0) {
              try {
                await onFrameRef.current(frame, isCurrent);
              } catch (error) {
                logger.error('Browser frame decode failed', 'useBrowserSocket', error);
              }
            }
            if (isCurrent()) {
              ws.send(JSON.stringify({ type: 'frame_ack' } satisfies BrowserClientMessage));
            }
          }
        } finally {
          decoding = false;
        }
      };

      const handleOpen = () => {
        ws.send(JSON.stringify({ type: 'auth', token } satisfies BrowserClientMessage));
      };

      const handleMessage = (event: MessageEvent) => {
        if (event.data instanceof Blob) {
          frames.push(event.data);
          if (!decoding) void pumpFrames();
          return;
        }
        let message: BrowserServerMessage;
        try {
          message = JSON.parse(event.data as string) as BrowserServerMessage;
        } catch {
          logger.error('Malformed browser frame', 'useBrowserSocket', event.data);
          return;
        }
        if (message.type === 'error') {
          toast.error(message.message);
          return;
        }
        if (message.type === 'cookies_result') {
          const pending = pendingCookiesRef.current;
          if (pending && (message.id === null || message.id === pending.id)) {
            pendingCookiesRef.current = null;
            pending.resolve(message);
          }
          return;
        }
        dispatch({ type: 'message', message });
      };

      const handleClose = (event: CloseEvent) => {
        wsRef.current = null;
        endPendingCookies();
        dispatch({ type: 'close', code: event.code });
      };

      ws.addEventListener('open', handleOpen);
      ws.addEventListener('message', handleMessage);
      ws.addEventListener('close', handleClose);

      teardown = () => {
        ws.removeEventListener('open', handleOpen);
        ws.removeEventListener('message', handleMessage);
        ws.removeEventListener('close', handleClose);
        ws.close();
        wsRef.current = null;
        endPendingCookies();
      };
    };

    void resolveSandboxClient(sandboxId)
      .getValidToken()
      .then((token) => {
        if (cancelled) return;
        if (!token) throw new Error('Missing browser auth token');
        connect(token);
      })
      .catch((error) => {
        if (cancelled) return;
        logger.error('Browser auth token mint failed', 'useBrowserSocket', error);
        dispatch({ type: 'fail', reason: 'auth_failed' });
      });

    return () => {
      cancelled = true;
      teardown?.();
    };
  }, [sandboxId, connectAttempt, enabled]);

  const send = useCallback((message: BrowserClientMessage) => {
    const ws = wsRef.current;
    if (ws?.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(message));
    }
  }, []);

  const requestCookies = useCallback(
    (request: CookiesRequest) =>
      new Promise<CookiesResultMessage>((resolve, reject) => {
        const ws = wsRef.current;
        if (ws?.readyState !== WebSocket.OPEN) {
          reject(new Error('Browser connection lost'));
          return;
        }
        pendingCookiesRef.current?.reject(new Error('Superseded by a newer cookie request'));
        pendingCookiesRef.current = { id: request.id, resolve, reject };
        ws.send(JSON.stringify(request));
      }),
    [],
  );

  const reset = useCallback(() => {
    send({ type: 'reset' });
    dispatch({ type: 'reset' });
  }, [send]);

  const reconnect = useCallback(() => setConnectAttempt((attempt) => attempt + 1), []);

  return { state, send, requestCookies, reset, reconnect };
}
