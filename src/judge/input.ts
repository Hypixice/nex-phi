export interface PointerState {
  id: number;
  /** World X in [-aspect, +aspect]. */
  x: number;
  /** World Y in [-1, +1]. */
  y: number;
  /** Normalized stage X in [-1, +1]. */
  nx: number;
  /** Normalized stage Y in [-1, +1]. */
  ny: number;
  /** Instantaneous movement speed (world units / frame) for Flick detection. */
  speed: number;
  /** Smoothed movement direction unit vector for Flick reversal detection. */
  dirX: number;
  dirY: number;
  /** Direction vector recorded when this pointer last consumed a Flick. */
  flickDirX: number;
  flickDirY: number;
  /** High-precision performance.now() timestamp (ms) of pointerdown. */
  pressPerfTime: number;
  /** True on the first judge tick after pointerdown. */
  justPressed: boolean;
  /** True if this pointer already triggered a Tap/Hold press this tick. */
  consumedPress: boolean;
  /** True if this pointer already triggered a Flick since last direction/stop. */
  flickUsed: boolean;
}

const IGNORED_KEYS = new Set([
  'Escape',
  'Tab',
  'CapsLock',
  'ShiftLeft',
  'ShiftRight',
  'ControlLeft',
  'ControlRight',
  'AltLeft',
  'AltRight',
  'MetaLeft',
  'MetaRight',
  'ContextMenu',
  'F1',
  'F2',
  'F3',
  'F4',
  'F5',
  'F6',
  'F7',
  'F8',
  'F9',
  'F10',
  'F11',
  'F12',
]);

/**
 * Unified multitouch + mouse + Phira-style keyboard input manager.
 */
export class InputManager {
  private readonly element: HTMLElement;
  private readonly pointers = new Map<number, PointerState>();
  private readonly heldKeys = new Set<string>();
  private keyboardPressQueue: number[] = [];
  private keyboardEnabled = false;
  private aspect = 16 / 9;

  private onPauseTap?: (clientX: number, clientY: number) => boolean;
  private onAnyInteraction?: () => void;
  private onImmediatePointerDown?: (p: PointerState) => void;

  private readonly handlePointerDown: (e: PointerEvent) => void;
  private readonly handlePointerMove: (e: PointerEvent) => void;
  private readonly handlePointerUp: (e: PointerEvent) => void;
  private readonly handleKeyDown: (e: KeyboardEvent) => void;
  private readonly handleKeyUp: (e: KeyboardEvent) => void;
  private readonly handleBlur: () => void;

  constructor(
    element: HTMLElement,
    callbacks?: {
      onPauseTap?: (clientX: number, clientY: number) => boolean;
      onAnyInteraction?: () => void;
      onImmediatePointerDown?: (p: PointerState) => void;
    },
  ) {
    this.element = element;
    this.onPauseTap = callbacks?.onPauseTap;
    this.onAnyInteraction = callbacks?.onAnyInteraction;
    this.onImmediatePointerDown = callbacks?.onImmediatePointerDown;

    this.handlePointerDown = (e: PointerEvent) => {
      this.onAnyInteraction?.();
      if (this.onPauseTap && this.onPauseTap(e.clientX, e.clientY)) {
        return;
      }
      const { x, y, nx, ny } = this.clientToWorld(e.clientX, e.clientY);
      const now = performance.now();
      const rawTs = typeof e.timeStamp === 'number' && e.timeStamp > 0 ? e.timeStamp : now;
      const pressPerfTime = Math.abs(now - rawTs) <= 250 ? rawTs : now;
      const ptr: PointerState = {
        id: e.pointerId,
        x,
        y,
        nx,
        ny,
        speed: 0,
        dirX: 0,
        dirY: 0,
        flickDirX: 0,
        flickDirY: 0,
        pressPerfTime,
        justPressed: true,
        consumedPress: false,
        flickUsed: false,
      };
      this.pointers.set(e.pointerId, ptr);
      this.onImmediatePointerDown?.(ptr);
    };

    this.handlePointerMove = (e: PointerEvent) => {
      const p = this.pointers.get(e.pointerId);
      if (!p) return;
      const { x, y, nx, ny } = this.clientToWorld(e.clientX, e.clientY);
      const dx = x - p.x;
      const dy = y - p.y;
      const dist = Math.hypot(dx, dy);
      p.x = x;
      p.y = y;
      p.nx = nx;
      p.ny = ny;
      p.speed = Math.max(p.speed * 0.45, dist);
      if (dist >= 0.004) {
        const ux = dx / dist;
        const uy = dy / dist;
        p.dirX = ux;
        p.dirY = uy;
        // Phira-style continuous Flick: if finger turns/reverses (> ~70deg), allow another Flick without lifting
        if (p.flickUsed && (p.flickDirX !== 0 || p.flickDirY !== 0)) {
          const dot = ux * p.flickDirX + uy * p.flickDirY;
          if (dot < 0.35) {
            p.flickUsed = false;
            p.flickDirX = 0;
            p.flickDirY = 0;
          }
        }
      } else {
        // Finger paused/slowed down -> reset flick lock
        p.flickUsed = false;
        p.flickDirX = 0;
        p.flickDirY = 0;
      }
    };

    this.handlePointerUp = (e: PointerEvent) => {
      this.pointers.delete(e.pointerId);
    };

    this.handleKeyDown = (e: KeyboardEvent) => {
      if (!this.keyboardEnabled) return;
      if (e.repeat) return;
      if (IGNORED_KEYS.has(e.code)) return;
      this.onAnyInteraction?.();
      if (!this.heldKeys.has(e.code)) {
        this.heldKeys.add(e.code);
        const now = performance.now();
        const rawTs = typeof e.timeStamp === 'number' && e.timeStamp > 0 ? e.timeStamp : now;
        this.keyboardPressQueue.push(Math.abs(now - rawTs) <= 250 ? rawTs : now);
      }
    };

    this.handleKeyUp = (e: KeyboardEvent) => {
      this.heldKeys.delete(e.code);
    };

    this.handleBlur = () => {
      this.pointers.clear();
      this.heldKeys.clear();
      this.keyboardPressQueue.length = 0;
    };

    element.addEventListener('pointerdown', this.handlePointerDown);
    window.addEventListener('pointermove', this.handlePointerMove);
    window.addEventListener('pointerup', this.handlePointerUp);
    window.addEventListener('pointercancel', this.handlePointerUp);
    window.addEventListener('keydown', this.handleKeyDown);
    window.addEventListener('keyup', this.handleKeyUp);
    window.addEventListener('blur', this.handleBlur);
  }

  public setAspect(aspect: number): void {
    this.aspect = aspect > 0 ? aspect : 16 / 9;
  }

  public setKeyboardEnabled(enabled: boolean): void {
    this.keyboardEnabled = enabled;
    if (!enabled) {
      this.heldKeys.clear();
      this.keyboardPressQueue.length = 0;
    }
  }

  /** Accept forwarded keyboard events from parent iframe (`twphigros` RPC). */
  public handleExternalKey(action: 'down' | 'up' | 'blur', code?: string): void {
    if (action === 'blur') {
      this.heldKeys.clear();
      this.keyboardPressQueue.length = 0;
      return;
    }
    if (!this.keyboardEnabled || !code || IGNORED_KEYS.has(code)) return;
    if (action === 'down') {
      this.onAnyInteraction?.();
      if (!this.heldKeys.has(code)) {
        this.heldKeys.add(code);
        this.keyboardPressQueue.push(performance.now());
      }
    } else if (action === 'up') {
      this.heldKeys.delete(code);
    }
  }

  private clientToWorld(clientX: number, clientY: number): {
    x: number;
    y: number;
    nx: number;
    ny: number;
  } {
    const rect = this.element.getBoundingClientRect();
    const w = Math.max(1, rect.width);
    const h = Math.max(1, rect.height);
    const nx = ((clientX - rect.left) / w) * 2 - 1;
    const ny = 1 - ((clientY - rect.top) / h) * 2;
    return {
      x: nx * this.aspect,
      y: ny,
      nx,
      ny,
    };
  }

  public getActivePointers(): PointerState[] {
    return Array.from(this.pointers.values());
  }

  public get hasAnyKeyHeld(): boolean {
    return this.keyboardEnabled && this.heldKeys.size > 0;
  }

  public consumeKeyboardPress(): number | null {
    if (!this.keyboardEnabled || this.keyboardPressQueue.length === 0) return null;
    return this.keyboardPressQueue.shift() ?? null;
  }

  public get pendingKeyboardPresses(): number {
    return this.keyboardEnabled ? this.keyboardPressQueue.length : 0;
  }

  /** Called at the end of each judge update frame to decay transient flags. */
  public endFrame(): void {
    for (const p of this.pointers.values()) {
      p.justPressed = false;
      p.consumedPress = false;
      p.speed *= 0.65;
    }
    this.keyboardPressQueue.length = 0;
  }

  public clear(): void {
    this.pointers.clear();
    this.heldKeys.clear();
    this.keyboardPressQueue.length = 0;
  }

  public destroy(): void {
    this.element.removeEventListener('pointerdown', this.handlePointerDown);
    window.removeEventListener('pointermove', this.handlePointerMove);
    window.removeEventListener('pointerup', this.handlePointerUp);
    window.removeEventListener('pointercancel', this.handlePointerUp);
    window.removeEventListener('keydown', this.handleKeyDown);
    window.removeEventListener('keyup', this.handleKeyUp);
    window.removeEventListener('blur', this.handleBlur);
  }
}
