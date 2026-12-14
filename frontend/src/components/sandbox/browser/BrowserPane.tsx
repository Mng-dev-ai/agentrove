import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
} from 'react';
import clsx from 'clsx';
import toast from 'react-hot-toast';
import { ArrowLeft, ArrowRight, Cookie, Hand, Power, RotateCw, Square } from 'lucide-react';
import { Button } from '@/components/ui/primitives/Button/Button';
import { Input } from '@/components/ui/primitives/Input/Input';
import { Spinner } from '@/components/ui/primitives/Spinner/Spinner';
import { PaneTabStrip } from '@/components/ui/shared/PaneTabStrip/PaneTabStrip';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog/ConfirmDialog';
import { FloatingTooltip } from '@/components/ui/FloatingTooltip/FloatingTooltip';
import { useMachineCapability } from '@/hooks/queries/useMachineQueries';
import { sandboxMachineId } from '@/store/machineOrigin';
import { useUIStore } from '@/store/uiStore';
import { IS_MAC_PLATFORM } from '@/utils/platform';
import { isImeComposing } from '@/utils/keyboard';
import {
  isPasteChord,
  keyMessage,
  letterbox,
  momentumStep,
  mouseMessage,
  touchScrollMessage,
  wheelMessage,
  type Velocity,
  type WheelInputMessage,
  type BrowserClientMessage,
  type CookiesRequest,
} from './browserInput';
import type {
  BrowserCloseReason,
  BrowserDialog,
  BrowserServerState,
  BrowserState,
} from './browserReducer';
import { cookiesOutcome, type CookiesAction, type CookiesOutcome } from './cookieImport';
import { CookieImportDialog } from './CookieImportDialog';
import { useBrowserSocket } from './useBrowserSocket';
import styles from './BrowserPane.module.scss';

const VIEW_DEBOUNCE_MS = 150;

// Under this a touch stays a tap, which reaches the page through its compatibility mouse events.
const TOUCH_SLOP_PX = 8;

// A finger held still this long before lifting ends the scroll without momentum.
const FLING_MAX_IDLE_MS = 100;

const RETRYABLE_ERRORS = new Set(['browser_in_use', 'browser_install_failed']);

const RESET_MESSAGE = 'Restart the workspace browser? Open tabs close; logins are kept.';

const STOP_MESSAGE = 'Stop the workspace browser? Open tabs close; logins are kept.';

const UNSUPPORTED_MESSAGE = 'Browser not available on this machine. Update Agentrove there.';

interface BrowserPaneProps {
  // Chat whose pane this tile belongs to; it claims that chat's pending URL.
  chatId: string;
  sandboxId: string;
  isVisible: boolean;
}

interface Overlay {
  message: string;
  action: { label: string; run: 'reconnect' | 'view' } | null;
}

interface ViewSize {
  width: number;
  height: number;
}

interface TouchDrag {
  pointerId: number;
  startX: number;
  startY: number;
  x: number;
  y: number;
  time: number;
  velocity: Velocity;
  dragging: boolean;
}

const CLOSED_OVERLAYS: Record<BrowserCloseReason, Overlay> = {
  auth_failed: {
    message: 'Browser authentication failed',
    action: { label: 'Reconnect', run: 'reconnect' },
  },
  sandbox_not_found: { message: "This workspace's sandbox wasn't found", action: null },
  unsupported_machine: {
    message: UNSUPPORTED_MESSAGE,
    action: { label: 'Retry', run: 'reconnect' },
  },
  disconnected: {
    message: 'Browser disconnected',
    action: { label: 'Reconnect', run: 'reconnect' },
  },
};

function overlayFor(state: BrowserState, browserSupported: boolean | undefined): Overlay | null {
  if (browserSupported === false) return { message: UNSUPPORTED_MESSAGE, action: null };
  if (state.phase === 'connecting') return { message: 'Starting browser…', action: null };
  if (state.phase === 'closed') {
    const supportedClose = browserSupported && state.reason === 'unsupported_machine';
    return CLOSED_OVERLAYS[supportedClose ? 'disconnected' : state.reason];
  }
  const { status, error, install_progress } = state.server;
  if (status === 'installing') {
    const progress = install_progress === null ? '' : ` ${install_progress}%`;
    return { message: `Downloading the browser for first use…${progress}`, action: null };
  }
  // Attach reports `stopped` until this viewer's first visible view starts the worker.
  if (status === 'starting' || (status === 'stopped' && !state.hasRun && !state.server.held)) {
    return { message: 'Starting browser…', action: null };
  }
  if (status === 'stopped') {
    return { message: 'Browser stopped', action: { label: 'Start', run: 'view' } };
  }
  if (status === 'unavailable') {
    return {
      message: error?.message ?? 'The workspace browser is unavailable',
      action: RETRYABLE_ERRORS.has(error?.code ?? '') ? { label: 'Retry', run: 'view' } : null,
    };
  }
  return null;
}

function controlStatus(state: BrowserState): string {
  if (state.phase !== 'live') return '';
  const { control, agent_chat } = state.server;
  if (control === 'agent') {
    return agent_chat
      ? `Agent is using the browser · ${agent_chat.title}`
      : 'Agent is using the browser';
  }
  if (control === 'user') return 'You have control';
  return '';
}

function controlButtonLabel(state: BrowserState): string {
  if (state.phase !== 'live') return 'Take control';
  const { control, agent_chat } = state.server;
  if (control === 'user') return 'Release to agent';
  if (control !== 'agent') return 'Take control';
  const chat = agent_chat ? ` (${agent_chat.title})` : '';
  return `Take control · agent is using the browser${chat}`;
}

function DialogBanner({
  dialog,
  disabled,
  onAnswer,
}: {
  dialog: BrowserDialog;
  disabled: boolean;
  onAnswer: (message: BrowserClientMessage) => void;
}) {
  const [text, setText] = useState(dialog.default);
  const isPrompt = dialog.kind === 'prompt';
  const accept = () =>
    onAnswer(isPrompt ? { type: 'dialog', accept: true, text } : { type: 'dialog', accept: true });
  return (
    <>
      <span className={styles['dialog-message']} title={dialog.message}>
        {dialog.message}
      </span>
      {isPrompt && (
        <Input
          variant="unstyled"
          className={styles['dialog-input']}
          value={text}
          disabled={disabled}
          aria-label="Dialog response"
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (isImeComposing(e)) return;
            if (e.key === 'Enter') accept();
          }}
        />
      )}
      <Button
        variant="outline"
        size="sm"
        className={styles['toolbar-button']}
        disabled={disabled}
        onClick={accept}
      >
        OK
      </Button>
      {dialog.kind !== 'alert' && (
        <Button
          variant="ghost"
          size="sm"
          className={styles['toolbar-button']}
          disabled={disabled}
          onClick={() => onAnswer({ type: 'dialog', accept: false })}
        >
          Cancel
        </Button>
      )}
    </>
  );
}

export function BrowserPane({ chatId, sandboxId, isVisible }: BrowserPaneProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<ImageBitmap | null>(null);
  const pendingMoveRef = useRef<BrowserClientMessage | null>(null);
  const moveFrameRef = useRef<number | null>(null);
  const pendingWheelRef = useRef<WheelInputMessage | null>(null);
  const wheelFrameRef = useRef<number | null>(null);
  const touchRef = useRef<TouchDrag | null>(null);
  // The compatibility mouse events a browser still fires after a short drag must not click.
  const dragEndedRef = useRef(false);
  const momentumFrameRef = useRef<number | null>(null);
  const [size, setSize] = useState<ViewSize | null>(null);
  const [urlDraft, setUrlDraft] = useState<string | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);
  const [confirmStop, setConfirmStop] = useState(false);
  const [cookieDialogOpen, setCookieDialogOpen] = useState(false);
  const cookieDialogOpenRef = useRef(false);
  const [cookiesPending, setCookiesPending] = useState<CookiesAction['type'] | null>(null);
  // A hidden window (the desktop app hides to the tray) throttles the page and stops frame acks.
  const [pageVisible, setPageVisible] = useState(() => document.visibilityState === 'visible');

  const serverRef = useRef<BrowserServerState | null>(null);

  const draw = useCallback(() => {
    const canvas = canvasRef.current;
    const frame = frameRef.current;
    const viewport = serverRef.current?.viewport;
    const context = frame && viewport ? canvas?.getContext('2d') : null;
    if (!canvas || !frame || !viewport || !context) return;
    const { scale, offsetX, offsetY } = letterbox(canvas.width, canvas.height, viewport);
    context.clearRect(0, 0, canvas.width, canvas.height);
    context.drawImage(frame, offsetX, offsetY, viewport.width * scale, viewport.height * scale);
  }, []);

  const handleFrame = useCallback(
    async (blob: Blob, isCurrent: () => boolean) => {
      const bitmap = await createImageBitmap(blob);
      if (!isCurrent()) {
        bitmap.close();
        return;
      }
      frameRef.current?.close();
      frameRef.current = bitmap;
      draw();
    },
    [draw],
  );

  const browserSupported = useMachineCapability(sandboxMachineId(sandboxId), 'workspace_browser');
  const { state, send, requestCookies, reset, reconnect } = useBrowserSocket(
    sandboxId,
    handleFrame,
    browserSupported !== false,
  );
  const server = state.phase === 'live' ? state.server : null;
  serverRef.current = server;
  // Input goes out only to a running browser.
  const live = state.phase === 'live' && state.server.status === 'ready' ? state.server : null;
  const liveRef = useRef(live);
  liveRef.current = live;
  const isLive = state.phase === 'live';

  const sendView = useCallback(
    (auto: boolean) => {
      if (size) {
        send({
          type: 'view',
          ...size,
          visible: isVisible && pageVisible,
          auto,
          max_in_flight: 6,
        });
      }
    },
    [send, size, isVisible, pageVisible],
  );

  useEffect(() => {
    const handleVisibility = () => setPageVisible(document.visibilityState === 'visible');
    document.addEventListener('visibilitychange', handleVisibility);
    return () => document.removeEventListener('visibilitychange', handleVisibility);
  }, []);

  useEffect(() => {
    if (isLive) sendView(true);
  }, [isLive, sendView]);

  // A navigate starts a stopped browser server-side, so it needs only the socket, not `ready`.
  const hasPendingUrl = useUIStore((s) => s.pendingBrowserUrl?.chatId === chatId);
  useEffect(() => {
    if (!isLive || !hasPendingUrl) return;
    const pending = useUIStore.getState().pendingBrowserUrl;
    if (pending?.chatId !== chatId) return;
    useUIStore.setState({ pendingBrowserUrl: null });
    send({ type: 'navigate', url: pending.url });
  }, [isLive, hasPendingUrl, chatId, send]);

  const viewportWidth = server?.viewport.width;
  const viewportHeight = server?.viewport.height;
  useEffect(() => draw(), [draw, viewportWidth, viewportHeight]);

  useEffect(() => {
    const surface = surfaceRef.current;
    if (!surface) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const observer = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      // Hidden tiles are zero-size; keep the last real size for their `visible: false` view.
      if (!rect?.width || !rect.height) return;
      const canvas = canvasRef.current;
      if (canvas) {
        canvas.width = Math.round(rect.width * window.devicePixelRatio);
        canvas.height = Math.round(rect.height * window.devicePixelRatio);
        draw();
      }
      clearTimeout(timer);
      timer = setTimeout(
        () => setSize({ width: Math.round(rect.width), height: Math.round(rect.height) }),
        VIEW_DEBOUNCE_MS,
      );
    });
    observer.observe(surface);
    return () => {
      observer.disconnect();
      clearTimeout(timer);
    };
  }, [draw]);

  // Each wheel op holds the remote queue for a frame, so one native event per op piles up.
  const flushWheel = useCallback(() => {
    if (wheelFrameRef.current !== null) cancelAnimationFrame(wheelFrameRef.current);
    wheelFrameRef.current = null;
    const wheel = pendingWheelRef.current;
    pendingWheelRef.current = null;
    if (wheel && liveRef.current) send(wheel);
  }, [send]);

  const queueWheel = useCallback(
    (wheel: WheelInputMessage) => {
      const pending = pendingWheelRef.current;
      if (pending && pending.modifiers === wheel.modifiers) {
        pendingWheelRef.current = {
          ...wheel,
          dx: pending.dx + wheel.dx,
          dy: pending.dy + wheel.dy,
        };
      } else {
        flushWheel();
        pendingWheelRef.current = wheel;
      }
      wheelFrameRef.current ??= requestAnimationFrame(flushWheel);
    },
    [flushWheel],
  );

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    // React registers wheel listeners as passive, so preventDefault needs a native one.
    const handleWheel = (e: WheelEvent) => {
      e.preventDefault();
      const current = liveRef.current;
      if (!current) return;
      queueWheel(wheelMessage(e, canvas.getBoundingClientRect(), current.viewport));
    };
    canvas.addEventListener('wheel', handleWheel, { passive: false });
    return () => canvas.removeEventListener('wheel', handleWheel);
  }, [queueWheel]);

  useEffect(
    () => () => {
      if (moveFrameRef.current !== null) cancelAnimationFrame(moveFrameRef.current);
      if (wheelFrameRef.current !== null) cancelAnimationFrame(wheelFrameRef.current);
      if (momentumFrameRef.current !== null) cancelAnimationFrame(momentumFrameRef.current);
      frameRef.current?.close();
    },
    [],
  );

  const handleMouseMove = (e: MouseEvent<HTMLCanvasElement>) => {
    // Hovering must not take the browser away from a working agent; only a deliberate action does.
    if (!live || live.control === 'agent' || dragEndedRef.current) return;
    pendingMoveRef.current = mouseMessage(
      'move',
      e,
      e.currentTarget.getBoundingClientRect(),
      live.viewport,
    );
    if (moveFrameRef.current !== null) return;
    moveFrameRef.current = requestAnimationFrame(() => {
      moveFrameRef.current = null;
      const move = pendingMoveRef.current;
      pendingMoveRef.current = null;
      const current = liveRef.current;
      if (move && current && current.control !== 'agent') send(move);
    });
  };

  const stopMomentum = () => {
    if (momentumFrameRef.current !== null) cancelAnimationFrame(momentumFrameRef.current);
    momentumFrameRef.current = null;
  };

  const runMomentum = (x: number, y: number, velocity: Velocity, time: number) => {
    momentumFrameRef.current = requestAnimationFrame((now) => {
      const elapsed = now - time;
      if (elapsed <= 0) {
        runMomentum(x, y, velocity, time);
        return;
      }
      const current = liveRef.current;
      const rect = canvasRef.current?.getBoundingClientRect();
      const next = momentumStep(velocity, elapsed);
      // A hidden pane measures 0×0, which has no letterbox scale.
      if (!current || !rect?.width || !rect.height || !next) {
        momentumFrameRef.current = null;
        return;
      }
      flushWheel();
      send(touchScrollMessage(x, y, next.x * elapsed, next.y * elapsed, rect, current.viewport));
      runMomentum(x, y, next, now);
    });
  };

  const handlePointerDown = (e: PointerEvent<HTMLCanvasElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    dragEndedRef.current = false;
    if (e.pointerType !== 'touch') return;
    stopMomentum();
    touchRef.current ??= {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      x: e.clientX,
      y: e.clientY,
      time: e.timeStamp,
      velocity: { x: 0, y: 0 },
      dragging: false,
    };
  };

  const handlePointerMove = (e: PointerEvent<HTMLCanvasElement>) => {
    if (e.pointerType !== 'touch') dragEndedRef.current = false;
    const drag = touchRef.current;
    if (!drag || drag.pointerId !== e.pointerId || !live) return;
    drag.dragging ||= Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY) >= TOUCH_SLOP_PX;
    if (!drag.dragging) return;
    const dx = e.clientX - drag.x;
    const dy = e.clientY - drag.y;
    const elapsed = e.timeStamp - drag.time;
    if (elapsed > 0) drag.velocity = { x: dx / elapsed, y: dy / elapsed };
    queueWheel(
      touchScrollMessage(
        e.clientX,
        e.clientY,
        dx,
        dy,
        e.currentTarget.getBoundingClientRect(),
        live.viewport,
      ),
    );
    drag.x = e.clientX;
    drag.y = e.clientY;
    drag.time = e.timeStamp;
  };

  const handlePointerUp = (e: PointerEvent<HTMLCanvasElement>) => {
    const drag = touchRef.current;
    if (drag?.pointerId !== e.pointerId) return;
    touchRef.current = null;
    dragEndedRef.current = drag.dragging;
    if (drag.dragging && e.timeStamp - drag.time < FLING_MAX_IDLE_MS) {
      runMomentum(drag.x, drag.y, drag.velocity, e.timeStamp);
    }
  };

  const handleMouseButton = (action: 'down' | 'up', e: MouseEvent<HTMLCanvasElement>) => {
    if (action === 'down') {
      e.preventDefault();
      e.currentTarget.focus();
    }
    if (!live || dragEndedRef.current) return;
    pendingMoveRef.current = null;
    flushWheel();
    send(mouseMessage(action, e, e.currentTarget.getBoundingClientRect(), live.viewport));
  };

  const handleKey = (action: 'down' | 'up', e: KeyboardEvent<HTMLCanvasElement>) => {
    // App shortcuts are consumed (and prevented) by window capture listeners first.
    if (e.defaultPrevented || !live || e.nativeEvent.isComposing) return;
    if (isPasteChord(e, IS_MAC_PLATFORM)) return;
    e.preventDefault();
    flushWheel();
    send(keyMessage(action, e, IS_MAC_PLATFORM));
  };

  const handlePaste = (e: ClipboardEvent<HTMLCanvasElement>) => {
    e.preventDefault();
    const text = e.clipboardData.getData('text/plain');
    if (!live || !text) return;
    flushWheel();
    send({ type: 'text', text });
  };

  // Also cleared on unmount, so a request the socket teardown rejects is reported by toast.
  useEffect(() => {
    cookieDialogOpenRef.current = cookieDialogOpen;
    return () => {
      cookieDialogOpenRef.current = false;
    };
  }, [cookieDialogOpen]);

  const runCookies = async (request: CookiesRequest): Promise<CookiesOutcome> =>
    cookiesOutcome(request, await requestCookies(request).catch(() => null));

  const submitCookies = async (action: CookiesAction): Promise<string | null> => {
    setCookiesPending(action.type);
    let outcome: CookiesOutcome;
    if (action.type === 'cookies_replace') {
      outcome = await runCookies(action.clear);
      if (outcome.ok) {
        const imported = await runCookies(action.import);
        outcome = imported.ok
          ? imported
          : { ok: false, message: `Existing cookies were already cleared. ${imported.message}` };
      }
    } else {
      outcome = await runCookies(action);
    }
    setCookiesPending(null);
    if (outcome.ok) {
      toast.success(outcome.message);
      setCookieDialogOpen(false);
      return null;
    }
    // A dialog closed while the request was pending no longer shows inline errors.
    if (!cookieDialogOpenRef.current) toast.error(outcome.message);
    return outcome.message;
  };

  const navigate = (url: string) => {
    const trimmed = url.trim();
    if (trimmed) send({ type: 'navigate', url: trimmed });
  };

  const overlay = overlayFor(state, browserSupported);
  const status = controlStatus(state);
  const controlLabel = controlButtonLabel(state);
  const tabs = server?.tabs ?? [];
  const overlayAction = overlay?.action;

  return (
    <div className={styles.pane}>
      <PaneTabStrip
        tabs={tabs.map((tab) => ({
          id: tab.id,
          label: tab.title || tab.url || 'New tab',
          title: tab.title || tab.url,
        }))}
        activeId={tabs.find((tab) => tab.active)?.id ?? null}
        onSelect={(tab) => send({ type: 'tab_select', tab })}
        onClose={(tab) => send({ type: 'tab_close', tab })}
        onAdd={() => send({ type: 'tab_new' })}
        closeLabel="Close tab"
        addLabel="New tab"
        disabled={!live}
      />

      <div className={styles.toolbar}>
        <FloatingTooltip content="Back">
          <Button
            variant="unstyled"
            className={styles['icon-button']}
            onClick={() => send({ type: 'back' })}
            disabled={!live}
            aria-label="Back"
          >
            <ArrowLeft className={styles['toolbar-icon']} />
          </Button>
        </FloatingTooltip>
        <FloatingTooltip content="Forward">
          <Button
            variant="unstyled"
            className={styles['icon-button']}
            onClick={() => send({ type: 'forward' })}
            disabled={!live}
            aria-label="Forward"
          >
            <ArrowRight className={styles['toolbar-icon']} />
          </Button>
        </FloatingTooltip>
        <FloatingTooltip content="Reload">
          <Button
            variant="unstyled"
            className={styles['icon-button']}
            onClick={() => send({ type: 'reload' })}
            disabled={!live}
            aria-label="Reload"
          >
            {server?.loading ? (
              <Spinner size="xs" />
            ) : (
              <RotateCw className={styles['toolbar-icon']} />
            )}
          </Button>
        </FloatingTooltip>
        <Input
          variant="unstyled"
          className={styles.url}
          value={urlDraft ?? server?.url ?? ''}
          disabled={!live}
          spellCheck={false}
          aria-label="Address"
          onFocus={(e) => {
            setUrlDraft(server?.url ?? '');
            e.currentTarget.select();
          }}
          onChange={(e) => setUrlDraft(e.target.value)}
          onBlur={() => setUrlDraft(null)}
          onKeyDown={(e) => {
            if (isImeComposing(e)) return;
            if (e.key === 'Enter') {
              navigate(e.currentTarget.value);
              e.currentTarget.blur();
            } else if (e.key === 'Escape') {
              e.currentTarget.blur();
            }
          }}
        />
        <span className="sr-only" aria-live="polite">
          {status}
        </span>
        <FloatingTooltip content={controlLabel}>
          <Button
            variant="unstyled"
            className={styles['icon-button']}
            onClick={() => send({ type: server?.control === 'user' ? 'release' : 'take_control' })}
            disabled={!live}
            aria-pressed={server?.control === 'user'}
            aria-label={controlLabel}
          >
            <Hand className={styles['toolbar-icon']} />
          </Button>
        </FloatingTooltip>
        {server?.cookie_import && (
          <FloatingTooltip content="Import cookies">
            <Button
              variant="unstyled"
              className={styles['icon-button']}
              onClick={() => setCookieDialogOpen(true)}
              disabled={
                (server.status !== 'ready' && server.status !== 'stopped') ||
                cookiesPending !== null
              }
              aria-label="Import cookies"
            >
              <Cookie className={styles['toolbar-icon']} />
            </Button>
          </FloatingTooltip>
        )}
        {server?.held !== undefined && (
          <FloatingTooltip content="Stop browser">
            <Button
              variant="unstyled"
              className={styles['icon-button']}
              onClick={() => setConfirmStop(true)}
              disabled={server.status !== 'ready'}
              aria-label="Stop browser"
            >
              <Square className={styles['toolbar-icon']} />
            </Button>
          </FloatingTooltip>
        )}
        <FloatingTooltip content="Restart browser">
          <Button
            variant="unstyled"
            className={styles['icon-button']}
            onClick={() => setConfirmReset(true)}
            disabled={!server}
            aria-label="Restart browser"
          >
            <Power className={styles['toolbar-icon']} />
          </Button>
        </FloatingTooltip>
      </div>

      <div className={styles.body}>
        <div
          ref={surfaceRef}
          className={clsx(styles.surface, server?.control === 'agent' && styles['surface--agent'])}
        >
          <canvas
            ref={canvasRef}
            className={styles.canvas}
            tabIndex={0}
            aria-label="Workspace browser page"
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={(e) => {
              const drag = touchRef.current;
              if (drag?.pointerId !== e.pointerId) return;
              touchRef.current = null;
              dragEndedRef.current = drag.dragging;
            }}
            onMouseMove={handleMouseMove}
            onMouseDown={(e) => handleMouseButton('down', e)}
            onMouseUp={(e) => handleMouseButton('up', e)}
            onContextMenu={(e) => e.preventDefault()}
            onKeyDown={(e) => handleKey('down', e)}
            onKeyUp={(e) => handleKey('up', e)}
            onPaste={handlePaste}
          />
          {/* Laid over the canvas: resizing it would resize the remote page under the agent. */}
          {server?.dialog && (
            <div className={styles['dialog-bar']} role="alertdialog" aria-label="Page dialog">
              <DialogBanner
                key={`${server.dialog.kind}:${server.dialog.message}`}
                dialog={server.dialog}
                disabled={!live}
                onAnswer={send}
              />
            </div>
          )}
        </div>
        {overlay && (
          <div className={styles.overlay}>
            <div className={styles['overlay-message']}>{overlay.message}</div>
            {overlayAction && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => (overlayAction.run === 'view' ? sendView(false) : reconnect())}
              >
                {overlayAction.label}
              </Button>
            )}
          </div>
        )}
      </div>

      {cookieDialogOpen && (
        <CookieImportDialog
          onClose={() => setCookieDialogOpen(false)}
          pending={cookiesPending}
          onSubmit={submitCookies}
        />
      )}

      <ConfirmDialog
        isOpen={confirmReset}
        onClose={() => setConfirmReset(false)}
        onConfirm={() => {
          reset();
          sendView(false);
        }}
        title="Restart browser"
        message={RESET_MESSAGE}
        confirmLabel="Restart"
        destructive
      />

      <ConfirmDialog
        isOpen={confirmStop}
        onClose={() => setConfirmStop(false)}
        onConfirm={() => send({ type: 'stop' })}
        title="Stop browser"
        message={STOP_MESSAGE}
        confirmLabel="Stop"
        destructive
      />
    </div>
  );
}
