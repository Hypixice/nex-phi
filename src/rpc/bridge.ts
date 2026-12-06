import type { FlipMode } from '../core/types.ts';
import type { PhiPlayer } from '../player.ts';

const NAMESPACE = 'twphigros';

interface RpcRequest {
  namespace: string;
  type: 'request';
  id: number | string;
  op: string;
  payload?: Record<string, unknown>;
}

interface RpcKeyMessage {
  namespace: string;
  type: 'key';
  action: 'down' | 'up' | 'blur';
  code?: string;
  key?: string;
}

function mapFlipAxis(axis: unknown): FlipMode {
  switch (axis) {
    case 'X轴':
    case 'x':
      return 'x';
    case 'Y轴':
    case 'y':
      return 'y';
    case 'X轴和Y轴':
    case 'xy':
      return 'xy';
    default:
      return 'none';
  }
}

/**
 * 100% compatible `namespace: 'twphigros'` postMessage RPC bridge
 * for drop-in integration with `phiplay/ui/src/play-host.ts`.
 */
export function attachTwphigrosRpcBridge(
  player: PhiPlayer,
  stageContainer: HTMLElement,
): () => void {
  const postEvent = (event: string, data?: unknown) => {
    if (window.parent && window.parent !== window) {
      window.parent.postMessage({ namespace: NAMESPACE, type: 'event', event, data }, '*');
    }
  };

  const postResponse = (id: number | string, ok: boolean, result?: unknown, error?: string) => {
    if (window.parent && window.parent !== window) {
      window.parent.postMessage(
        { namespace: NAMESPACE, type: 'response', id, ok, result, error },
        '*',
      );
    }
  };

  const onMessage = async (ev: MessageEvent) => {
    const msg = ev.data;
    if (!msg || typeof msg !== 'object' || msg.namespace !== NAMESPACE) return;

    if (msg.type === 'probe') {
      postEvent('ready');
      return;
    }

    if (msg.type === 'key') {
      const km = msg as RpcKeyMessage;
      player.input.handleExternalKey(km.action, km.code);
      return;
    }

    if (msg.type !== 'request') return;
    const req = msg as RpcRequest;
    const p = req.payload ?? {};

    try {
      let result: unknown = true;

      switch (req.op) {
        case 'create':
          result = true;
          break;

        case 'createArchive': {
          const url = String(p.url ?? '');
          const name = typeof p.name === 'string' ? p.name : undefined;
          const diff = typeof p.diff === 'string' ? p.diff : undefined;
          const chart = await player.loadArchiveUrl(url, { name, diff });
          result = {
            name: chart.meta.name,
            level: chart.meta.level,
            noteCount: chart.noteCount,
            duration: chart.duration,
          };
          break;
        }

        case 'prepare':
          player.prepare();
          break;

        case 'setResourcePack': {
          const bytes = p.bytes instanceof ArrayBuffer ? p.bytes : null;
          await player.setResourcePack(bytes);
          break;
        }

        case 'resetData':
          player.resetData();
          break;

        case 'play':
          player.play();
          break;

        case 'show':
          stageContainer.style.visibility = 'visible';
          break;

        case 'hide':
          stageContainer.style.visibility = 'hidden';
          break;

        case 'setTransparent':
          document.body.style.background = p.transparent ? 'transparent' : '#080a0f';
          break;

        case 'setPointerPassThrough':
          stageContainer.style.pointerEvents = p.enabled ? 'none' : 'auto';
          break;

        case 'setNoteScale': {
          const raw = Number(p.scale);
          // twphigros RPC convention: 0.1 === 1.00x note width
          const normalized = Number.isFinite(raw) && raw > 0 ? (raw <= 0.35 ? raw * 10 : raw) : 1;
          player.config.noteScale = Math.max(0.4, Math.min(2.5, normalized));
          break;
        }

        case 'autoNoteScale': {
          const w = stageContainer.clientWidth || 1280;
          player.config.noteScale = Math.max(0.75, Math.min(1.35, w / 1280));
          break;
        }

        case 'setPlayMode':
          // `manual: true` -> autoplay false
          player.config.autoplay = p.manual === false;
          break;

        case 'setRenderScale':
          player.config.renderScale = Math.max(0.5, Math.min(2.0, Number(p.scale) || 1));
          player.resize();
          break;

        case 'setFlip':
          player.setFlip(mapFlipAxis(p.axis));
          break;

        case 'capture':
          result = player.capture();
          break;

        case 'setBackgroundVisible':
          player.config.backgroundVisible = Boolean(p.visible ?? true);
          break;

        case 'setBackgroundImage':
          await player.setBackgroundUrl(String(p.url ?? ''));
          break;

        case 'setBackgroundDim':
          player.config.backgroundDim = Math.max(0, Math.min(1, Number(p.value) || 0));
          break;

        case 'setChartOffset':
          player.config.chartOffsetMs = Number(p.offset) || 0;
          break;

        case 'setMusicVolume':
          player.config.musicVolume = Number(p.value) || 0;
          player.audio.setMusicVolume(player.config.musicVolume);
          break;

        case 'setSoundVolume':
          player.config.soundVolume = Number(p.value) || 0;
          player.audio.setSoundVolume(player.config.soundVolume);
          break;

        case 'setParameter': {
          const name = String(p.name ?? '');
          const val = p.value;
          if (name === 'particle.size') player.config.particleSize = Number(val) || 1;
          else if (name === 'particle.radius') player.config.particleRadius = Number(val) || 1;
          else if (name === 'noise.enabled') player.config.noiseEnabled = Boolean(val);
          else if (name === 'noise.mechanic') player.config.noiseMechanic = Boolean(val);
          else if (name === 'noise.precise') player.config.noisePrecise = Boolean(val);
          else if (name === 'noise.noDistortion') player.config.noiseNoDistortion = Boolean(val);
          else if (name === 'noise.lowPerf') player.config.noiseLowPerf = Boolean(val);
          break;
        }

        case 'setFontUrl':
          await player.setFontUrl(String(p.url ?? ''));
          break;

        case 'getResult':
          result = player.judge.getResult();
          break;

        case 'setting': {
          const name = String(p.name ?? '');
          const enabled = Boolean(p.enabled);
          if (name === 'audioStable') {
            player.config.audioStable = enabled;
            player.audio.setAudioStable(enabled);
          } else if (name === 'keyboardPlay') {
            player.config.keyboardPlay = enabled;
            player.input.setKeyboardEnabled(enabled);
          } else if (name === 'feedback') {
            player.config.hitFxEnabled = enabled;
          } else if (name === 'imageBlur') {
            player.config.backgroundBlur = enabled;
          } else if (name === 'highLight') {
            player.config.highlightMulti = enabled;
          } else if (name === 'lineColor') {
            player.config.lineColorFeedback = enabled;
          } else if (name === 'showTransition') {
            player.config.showTransition = enabled;
          } else if (name === 'rendererEvents') {
            player.config.shaderEnabled = enabled;
          }
          break;
        }

        case 'pause':
          player.pause();
          break;

        case 'resume':
          player.resume();
          break;

        case 'togglePause':
          player.togglePause();
          break;

        case 'practiceOpen':
          player.practice.active = true;
          break;

        case 'practiceSetRange':
          player.setPracticeRange(
            Number(p.startTime) || 0,
            Number(p.endTime) || 30,
            Number(p.speed) || 1,
          );
          break;

        case 'practicePreview':
          player.practicePreview(Number(p.time) || 0);
          break;

        case 'practiceStart':
          player.practice.active = true;
          player.play();
          break;

        case 'practiceExit':
          player.exitPractice();
          break;

        case 'end':
          player.end();
          break;

        case 'destroy':
          player.destroy();
          break;

        case 'dumpJudge':
          result = player.judge.dumpJudge();
          break;

        default:
          throw new Error(`Unsupported RPC operation: ${req.op}`);
      }

      postResponse(req.id, true, result);
    } catch (err) {
      const msgText = err instanceof Error ? err.message : String(err);
      postResponse(req.id, false, undefined, msgText);
      postEvent('error', msgText);
    }
  };

  window.addEventListener('message', onMessage);
  postEvent('hostModuleStart');
  postEvent('ready');

  return () => {
    window.removeEventListener('message', onMessage);
  };
}
