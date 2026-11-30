import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import toast from 'react-hot-toast';
import { resolveSandboxClient, resolveSandboxWs } from '@/lib/api';
import { logger } from '@/utils/logger';
import type { BrowserClientMessage } from './browserInput';
import { browserReducer, INITIAL_BROWSER_STATE, type BrowserServerMessage } from './browserReducer';

export function useBrowserSocket(sandboxId: string, onFrame: (frame: Blob) => Promise<void>) {
  const [state, dispatch] = useReducer(browserReducer, INITIAL_BROWSER_STATE);
  const [connectAttempt, setConnectAttempt] = useState(0);
  const wsRef = useRef<WebSocket | null>(null);
  const onFrameRef = useRef(onFrame);
  onFrameRef.current = onFrame;

  useEffect(() => {
    dispatch({ type: 'connect' });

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

    const connect = (token: string) => {
      const ws = new WebSocket(`${baseUrl}/${sandboxId}/browser`);
      wsRef.current = ws;

      const handleOpen = () => {
        ws.send(JSON.stringify({ type: 'auth', token } satisfies BrowserClientMessage));
        dispatch({ type: 'open' });
      };

      const handleMessage = (event: MessageEvent) => {
        if (event.data instanceof Blob) {
          void onFrameRef.current(event.data).finally(() => {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ type: 'frame_ack' } satisfies BrowserClientMessage));
            }
          });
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
        dispatch({ type: 'message', message });
      };

      const handleClose = (event: CloseEvent) => {
        wsRef.current = null;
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
  }, [sandboxId, connectAttempt]);

  const send = useCallback((message: BrowserClientMessage) => {
    const ws = wsRef.current;
    if (ws?.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(message));
    }
  }, []);

  const takeControl = useCallback(() => {
    send({ type: 'take_control' });
    dispatch({ type: 'take_control' });
  }, [send]);

  const reset = useCallback(() => {
    send({ type: 'reset' });
    dispatch({ type: 'reset' });
  }, [send]);

  const reconnect = useCallback(() => setConnectAttempt((attempt) => attempt + 1), []);

  return { state, send, takeControl, reset, reconnect };
}
