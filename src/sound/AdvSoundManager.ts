import { Howl, Howler } from "howler";
import type { StageFrameClock } from "../core/StageFrameClock";
import { OfflineStageAudio, type OfflineStageSound } from "./OfflineStageAudio";
import { requireCanonicalStoryResourceUrl } from "../runtime";
import type { StoryResourceResolver } from "../rendering/StorySceneBackend";
import {
  estimateVegaVisemeFrame,
  type AdvVoiceAnalyzer,
  type VegaVoiceAnalysisSource,
  type VegaVoiceAnalyzer,
} from "./VoiceAnalysis";
import { canUseStoryHtml5Audio, prepareStoryAudio } from "./StoryAudioPrimer";
import {
  AudioClipPlayer,
  audioClipEnvelope,
  type StoryAudioClip,
  type StoryAudioClipSnapshot,
} from "./AudioClipPlayer";

export type {
  AdvVoiceAnalyzer,
  AdvVoicePcmSnapshot,
  AdvVoiceSpectrumSample,
  VegaViseme,
  VegaVisemeFrame,
  VegaVoiceAnalysisSource,
  VegaVoiceAnalyzer,
  VegaVoicePcmFrame,
  VegaVoiceSpectrumFrame,
} from "./VoiceAnalysis";

// --- Local types for game-engine sound descriptors and state ---

export type AdvSoundCategory = "Bgm" | "Se" | "Voice";

/** A sound resource descriptor from the game engine (Sound, CueSheet, etc.) */
export interface AdvSoundDescriptor {
  categoryName?: string;
  soundId?: number;
  id?: number;
  cueName?: string;
  cueSheetName?: string;
  playableUrl?: string;
  isLoop?: boolean;
  /** Per-cue gain authored by the source story (before category/user gain). */
  volume?: number;
}

export interface AdvSoundPreparationEntry {
  readonly index: number;
  readonly category: AdvSoundCategory;
  readonly sound: AdvSoundDescriptor;
}

/** Audio configuration from the story runtime */
interface AdvSoundRuntime {
  audio?: {
    categoryVolumes?: Partial<Record<AdvSoundCategory, number>>;
    preparationPlan?: readonly AdvSoundPreparationEntry[];
  };
}

/** Mutable audio state shared with the story engine */
interface AdvSoundState {
  commandIndex?: number;
  currentCommand?: { index?: number } | null;
  loading?: boolean;
  ready?: boolean;
  audio: {
    bgm: string;
    se: string;
    voice: string;
  };
  session?: {
    sePlayIds?: number[];
    currentVoicePlayIds?: number[];
  };
}

type SePlayOptions = {
  delaySeconds?: number;
  durationSeconds?: number;
  fadeOutSeconds?: number;
  offsetSeconds?: number;
  playbackRate?: number;
};

type NativeSoundWindow = { offsetSeconds: number; durationSeconds: number; playbackRate: number };

type ManagedHowl = {
  playId: number;
  howlId: number;
  soundId: number;
  label: string;
  category: AdvSoundCategory;
  sound: AdvSoundDescriptor | null;
  howl: Howl;
  analyzer: VegaVoiceAnalyzer | null;
  stopTimer: ReturnType<typeof setTimeout> | null;
  cleanupTimer: ReturnType<typeof setTimeout> | null;
  loadTimer: ReturnType<typeof setTimeout> | null;
  stopping: boolean;
  playbackStarted: boolean;
  playbackSettled: boolean;
};

type VoicePlaybackCompletion = "ended" | "stopped" | "failed";

export interface WaitForVoicePlaybackOptions {
  signal?: AbortSignal;
  scopeSignal?: AbortSignal;
  isScopeCurrent?: () => boolean;
}

type BgmFadeState = {
  readonly target: "effective-volume" | "silence";
  readonly endsAtMilliseconds: number;
  completionTimer: ReturnType<typeof setTimeout> | null;
};

type EpisodeAudioSource = {
  readonly url: string;
  readonly release: () => void;
};

const AUDIO_LOAD_TIMEOUT_MS = 30_000;
const MAXIMUM_WARM_HOWLS = 24;
const MAXIMUM_WARM_DECODED_BYTES = 16 * 1024 * 1024;
type CaptureMediaElement = HTMLMediaElement & { captureStream?(): MediaStream; mozCaptureStream?(): MediaStream };
type CapturedMediaInput = {
  readonly node?: MediaStreamAudioSourceNode;
  readonly gain: GainNode;
  refresh(): void;
  dispose(): void;
};
let audioDeviceUsers = 0,
  audioDeviceAutoSuspend = true;
function retainAudioDevice(): () => void {
  const device = Howler as typeof Howler & { _autoResume?(): void; _autoSuspend?(): void };
  if (audioDeviceUsers++ === 0) {
    audioDeviceAutoSuspend = Howler.autoSuspend;
    Howler.autoSuspend = false;
  }
  device._autoResume?.();
  return () => {
    if (--audioDeviceUsers === 0) {
      Howler.autoSuspend = audioDeviceAutoSuspend;
      device._autoSuspend?.();
    }
  };
}

/** Snapshot type for save/restore of BGM state */
export type AdvSoundSnapshot = {
  clips?: StoryAudioClipSnapshot[];
  bgm: AdvSoundDescriptor | null;
  bgmPositionSeconds: number;
  bgmPlaying: boolean;
  movieSoundVolume: number;
  categoryVolumes: [AdvSoundCategory, number][];
  frameStamp: number;
  lastBgmOrSeFrame: number;
  lastBgmLabel: string;
  lastBgmSource?: string;
  lastSeLabel: string;
};

// --- Internal Howler type extensions for voice analysis ---
// These access private Howler APIs (_soundById, _webAudio, _sounds, _node)
// not covered by @types/howler.

/** Minimal duck type for Howler's internal audio node tree */
interface HowlSoundNode {
  connect(node: AudioNode): void;
  disconnect(node?: AudioNode): void;
  bufferSource?: HowlSoundNode;
  buffer?: AudioBuffer;
}

/** Howler's internal sound instance */
interface HowlSoundInternal {
  _node?: HowlSoundNode;
  _paused?: boolean;
  _ended?: boolean;
}

/** Howl extended with internal APIs needed for voice analysis */
interface HowlExtended extends Howl {
  /** @internal Howler private: look up a sound instance by ID */
  _soundById(id: number): HowlSoundInternal | null;
  /** @internal Howler private: whether this Howl uses Web Audio backend */
  _webAudio?: boolean;
  /** @internal Howler private: pool of sound instances */
  _sounds?: HowlSoundInternal[];
  /** @internal Howler private: playback start is waiting on load/resume */
  _playLock?: boolean;
  /** @internal Howler private: deferred operations, including queued play */
  _queue?: Array<{ event?: string }>;
}

// --- Utility functions ---

function clampVolume(value: number | undefined | null, fallback = 1): number {
  const next = Number(value);
  if (!Number.isFinite(next)) return fallback;
  return Math.max(0, Math.min(1, next));
}

function finiteSeconds(value: number | undefined | null, fallback = 0): number {
  const next = Number(value);
  return Number.isFinite(next) ? Math.max(0, next) : fallback;
}

function categoryKey(soundOrName: string | AdvSoundDescriptor | null | undefined): AdvSoundCategory | "" {
  const raw = typeof soundOrName === "string" ? soundOrName : soundOrName?.categoryName;
  const key = String(raw || "").toLowerCase();
  if (key === "bgm") return "Bgm";
  if (key === "se") return "Se";
  if (key === "voice") return "Voice";
  return "";
}

function soundId(sound: AdvSoundDescriptor | null | undefined): number {
  const id = Number(sound?.soundId ?? sound?.id ?? 0);
  return Number.isFinite(id) ? Math.trunc(id) : 0;
}

function soundLabel(sound: AdvSoundDescriptor | null | undefined): string {
  return sound?.cueName || sound?.cueSheetName || String(soundId(sound) || "") || sound?.playableUrl || "";
}

function localPlaybackUrl(url: string | undefined | null, label: string): string {
  const value = String(url || "");
  if (!value) return "";
  if (/^https?:\/\//i.test(value))
    throw new Error(`ADV ${label} playback must use local assets, got remote URL: ${value}`);
  return requireCanonicalStoryResourceUrl(value, `${label} playback`);
}

function audioWarmKey(category: AdvSoundCategory, source: string): string {
  return `${category}\u0000${source}`;
}

function audioFormat(source: string): string[] | undefined {
  const extension = /\.([a-z0-9]+)(?:[?#]|$)/iu.exec(source)?.[1]?.toLowerCase();
  return extension ? [extension] : undefined;
}

function clonePlain<T>(value: T): T {
  if (value == null) return value;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return value;
  }
}

function monotonicMilliseconds(): number {
  return globalThis.performance?.now?.() ?? Date.now();
}

function waitForAudioWarmup(pending: Promise<void>, signal: AbortSignal | undefined, source: string): Promise<void> {
  if (!signal) return pending;
  if (signal.aborted) {
    const error = new Error(`Audio preload was aborted: ${source}`);
    error.name = "AbortError";
    return Promise.reject(error);
  }
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (callback: () => void): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", abort);
      callback();
    };
    const abort = (): void =>
      finish(() => {
        const error = new Error(`Audio preload was aborted: ${source}`);
        error.name = "AbortError";
        reject(error);
      });
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    pending.then(
      () => finish(resolve),
      (error: unknown) => finish(() => reject(error)),
    );
  });
}

function audioPreloadAbortError(source = "episode audio"): Error {
  const error = new Error(`Audio preload was aborted: ${source}`);
  error.name = "AbortError";
  return error;
}

function waitForEpisodeAudioSource(
  pending: Promise<EpisodeAudioSource>,
  signal: AbortSignal | undefined,
  source: string,
): Promise<EpisodeAudioSource> {
  if (!signal) return pending;
  if (signal.aborted) {
    const error = new Error(`Audio preload was aborted: ${source}`);
    error.name = "AbortError";
    return Promise.reject(error);
  }
  return new Promise<EpisodeAudioSource>((resolve, reject) => {
    let settled = false;
    const finish = (callback: () => void): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", abort);
      callback();
    };
    const abort = (): void =>
      finish(() => {
        const error = new Error(`Audio preload was aborted: ${source}`);
        error.name = "AbortError";
        reject(error);
      });
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    pending.then(
      (value) => finish(() => resolve(value)),
      (error: unknown) => finish(() => reject(error)),
    );
  });
}

function attachVoiceAnalyzer(entry: ManagedHowl): AdvVoiceAnalyzer | null {
  if (entry.category !== "Voice" || entry.analyzer) return entry.analyzer;
  const howl = entry.howl as HowlExtended;
  const ctx = Howler.ctx;
  if (!ctx || !howl?._webAudio) return null;
  const sound = typeof howl._soundById === "function" ? howl._soundById(entry.howlId) : null;
  const outputNode = sound?._node;
  const sourceNode: HowlSoundNode | undefined = outputNode?.bufferSource ?? outputNode;
  if (!sourceNode?.connect) return null;
  try {
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    analyser.smoothingTimeConstant = 0;
    sourceNode.connect(analyser);
    const samples = new Float32Array(analyser.fftSize);
    const spectrum = new Uint8Array(analyser.frequencyBinCount);
    const sampleRate = Math.max(1, Number(ctx.sampleRate) || 44100);
    const resolveAudioBuffer = (): AudioBuffer | null => {
      const buffer =
        sourceNode?.bufferSource?.buffer ||
        sound?._node?.bufferSource?.buffer ||
        howl?._sounds?.[0]?._node?.bufferSource?.buffer;
      return buffer && typeof buffer.getChannelData === "function" ? buffer : null;
    };
    const currentSamplePosition = (audioSampleRate: number) => {
      try {
        const seek = Number(howl.seek(entry.howlId));
        return Math.max(0, Math.floor((Number.isFinite(seek) ? seek : 0) * audioSampleRate));
      } catch {
        return 0;
      }
    };
    const sampleRms = () => {
      try {
        analyser.getFloatTimeDomainData(samples);
      } catch {
        return 0;
      }
      let sum = 0;
      for (let i = 0; i < samples.length; i += 1) sum += samples[i] * samples[i];
      return Math.sqrt(sum / Math.max(1, samples.length));
    };
    const sampleSpectrum: VegaVoiceAnalyzer["sampleSpectrum"] = () => {
      try {
        analyser.getByteFrequencyData(spectrum);
      } catch {
        return null;
      }
      const nyquist = sampleRate * 0.5;
      const binHz = nyquist / Math.max(1, spectrum.length);
      let total = 0;
      let weighted = 0;
      let low = 0;
      let mid = 0;
      let high = 0;
      for (let i = 0; i < spectrum.length; i += 1) {
        const hz = (i + 0.5) * binHz;
        if (hz < 80 || hz > 5000) continue;
        const mag = spectrum[i] / 255;
        const energy = mag * mag;
        total += energy;
        weighted += energy * hz;
        if (hz < 500) low += energy;
        else if (hz < 1800) mid += energy;
        else high += energy;
      }
      if (total <= 0.000001) return { rms: sampleRms(), centroid: 0, low: 0, mid: 0, high: 0 };
      return {
        rms: sampleRms(),
        centroid: Math.max(0, Math.min(1, weighted / total / 5000)),
        low: low / total,
        mid: mid / total,
        high: high / total,
      };
    };
    const samplePcm: VegaVoiceAnalyzer["samplePcm"] = () => {
      const audioBuffer = resolveAudioBuffer();
      if (!audioBuffer || audioBuffer.numberOfChannels < 1) return null;
      const audioSampleRate = Math.max(1, Math.trunc(Number(audioBuffer.sampleRate) || sampleRate));
      const channelData = audioBuffer.getChannelData(0);
      return {
        sourceKey: entry.playId,
        channelData,
        sampleRate: audioSampleRate,
        samplePosition: Math.min(channelData.length, currentSamplePosition(audioSampleRate)),
      };
    };
    return {
      sampleRms,
      sampleSpectrum,
      samplePcm,
      sampleMotionSyncPcm: samplePcm,
      sampleViseme: () => {
        const spectrumFrame = sampleSpectrum();
        if (!spectrumFrame) return null;
        return estimateVegaVisemeFrame(spectrumFrame, samplePcm());
      },
      dispose: () => {
        try {
          sourceNode.disconnect(analyser);
        } catch {}
      },
    };
  } catch {
    return null;
  }
}

export class AdvSoundManager {
  runtime: AdvSoundRuntime;
  state: AdvSoundState;
  masterVolume: number;
  categoryVolumes: Map<AdvSoundCategory, number>;
  userCategoryVolumes: Map<AdvSoundCategory, number>;
  bgm: ManagedHowl | null;
  se: Set<ManagedHowl>;
  seBySoundId: Map<number, Set<ManagedHowl>>;
  voices: Set<ManagedHowl>;
  pendingTimers: Set<ReturnType<typeof setTimeout>>;
  movieSoundVolume: number;
  lastBgmOrSeFrame: number;
  frameStamp: number;
  lastBgmLabel: string;
  private lastBgmSource = "";
  lastSeLabel: string;
  warmHowls: Map<string, Howl>;
  nextPlayIdValue: number;
  private readonly warmHowlLoads: Map<string, Promise<void>>;
  private readonly warmHowlCancels: Map<string, (error?: Error) => void>;
  private readonly episodeWarmKeys: Set<string>;
  private readonly resources?: StoryResourceResolver;
  private readonly episodeAudioSources: Map<string, EpisodeAudioSource>;
  private readonly episodeAudioSourceLoads: Map<string, Promise<EpisodeAudioSource>>;
  private episodeAudioLifecycle: AbortController;
  private episodeAudioGeneration = 0;
  private disposing: boolean;
  private readonly bgmFades: Map<ManagedHowl, BgmFadeState>;
  private readonly voicePlaybackCompletions: Map<number, VoicePlaybackCompletion>;
  private readonly voicePlaybackWaiters: Map<number, Set<(completion: VoicePlaybackCompletion) => void>>;
  private readonly preparationPlan: readonly AdvSoundPreparationEntry[];
  private upcomingKeys = new Set<string>();
  private preparingUpcoming = new Set<string>();
  private deferredUpcoming = new Set<string>();
  private preparationIndex = -1;
  private clipPlayer?: AudioClipPlayer;
  private exportAudio?: { clock: StageFrameClock; mixer: OfflineStageAudio; bgm?: OfflineStageSound };
  private transportPaused = true;
  private captureDestination?: MediaStreamAudioDestinationNode;
  private captureClock?: ConstantSourceNode;
  private releaseCaptureDevice?: () => void;
  private readonly captureNodes = new Set<AudioNode>();
  private readonly mediaCaptures = new Map<HTMLMediaElement, CapturedMediaInput>();

  private get audioClips(): AudioClipPlayer {
    if (!this.clipPlayer) {
      if (!Howler.ctx || !Howler.masterGain) throw new Error("Audio device unavailable");
      this.clipPlayer = new AudioClipPlayer(
        Howler.ctx,
        Howler.masterGain,
        (category) => this.effectiveVolume(category),
        this.resources,
        retainAudioDevice,
      );
      this.clipPlayer.setCapture(this.captureDestination);
      this.clipPlayer.setPaused(this.transportPaused);
    }
    return this.clipPlayer;
  }

  async playAudioClip(
    clip: StoryAudioClip,
    signal?: AbortSignal,
    onVoice?: (source: VegaVoiceAnalysisSource, durationSeconds: number) => void,
  ): Promise<void> {
    if (this.exportAudio) {
      const { clock, mixer } = this.exportAudio;
      if (signal?.aborted || clock.signal.aborted) return;
      const clipVolume = clip.muted ? 0 : clip.volume * clip.trackVolume;
      const sound = mixer.play({
        url: clip.source,
        category: clip.category,
        clip,
        video: clip.sourceKind === "video",
        gain: clipVolume * this.effectiveVolume(clip.category),
      });
      const stop = () => mixer.stop(sound);
      signal?.addEventListener("abort", stop, { once: true });
      clock.signal.addEventListener("abort", stop, { once: true });
      try {
        onVoice?.(sound, clip.durationSeconds);
        await sound.done;
      } finally {
        signal?.removeEventListener("abort", stop);
        clock.signal.removeEventListener("abort", stop);
      }
      return;
    }
    await this.audioClips.play(clip, 0, signal, onVoice);
  }

  async prepareAudioClip(clip: StoryAudioClip): Promise<void> {
    if (this.exportAudio) await this.exportAudio.mixer.prepare(clip.source, clip.sourceKind === "video");
    else await this.audioClips.prepare(clip);
  }

  beginFrameExport(clock: StageFrameClock, retainMix = true, mixStart = 0): OfflineStageAudio {
    this.suspendForSeek();
    const mixer = new OfflineStageAudio(clock, this.resources, retainMix, mixStart);
    this.exportAudio = { clock, mixer };
    return mixer;
  }

  endFrameExport(): void {
    this.exportAudio = undefined;
  }

  setTransportPaused(paused: boolean): void {
    this.transportPaused = paused;
    this.clipPlayer?.setPaused(paused);
  }

  private tapEntry(entry: ManagedHowl): void {
    if (!this.captureDestination || !Howler.ctx) return;
    const node = (entry.howl as HowlExtended)._soundById(entry.howlId)?._node;
    if (!node) return;
    let output: AudioNode;
    if (node instanceof HTMLMediaElement) {
      const existing = this.mediaCaptures.get(node);
      if (existing) {
        existing.refresh();
        return;
      }
      const media = node as CaptureMediaElement,
        capture = media.captureStream ?? media.mozCaptureStream;
      if (!capture) throw new Error("Audio capture unavailable");
      const context = Howler.ctx,
        stream = capture.call(media),
        gain = context.createGain();
      let input: MediaStreamAudioSourceNode | undefined;
      const connect = () => {
        input?.disconnect();
        input = undefined;
        const tracks = stream.getAudioTracks().filter((track) => track.readyState === "live");
        if (tracks.length) {
          input = context.createMediaStreamSource(new MediaStream(tracks));
          input.connect(gain);
        }
      };
      const volume = () => gain.gain.setValueAtTime(node.muted ? 0 : node.volume, context.currentTime);
      stream.addEventListener("addtrack", connect);
      stream.addEventListener("removetrack", connect);
      node.addEventListener("volumechange", volume);
      this.mediaCaptures.set(node, {
        get node() {
          return input;
        },
        gain,
        refresh: () => {
          connect();
          volume();
        },
        dispose() {
          stream.removeEventListener("addtrack", connect);
          stream.removeEventListener("removetrack", connect);
          node.removeEventListener("volumechange", volume);
          input?.disconnect();
          gain.disconnect();
          for (const track of stream.getTracks()) track.stop();
        },
      });
      connect();
      volume();
      output = gain;
    } else output = node as unknown as AudioNode;
    if (!this.captureNodes.has(output)) {
      output.connect(this.captureDestination);
      this.captureNodes.add(output);
    }
  }

  beginAudioCapture(): MediaStream {
    this.endAudioCapture();
    const context = Howler.ctx;
    if (!context) throw new Error("Audio device unavailable");
    const prototype = HTMLMediaElement.prototype as CaptureMediaElement;
    if (!prototype.captureStream && !prototype.mozCaptureStream) throw new Error("Audio capture unavailable");
    this.captureDestination = context.createMediaStreamDestination();
    this.releaseCaptureDevice = retainAudioDevice();
    const clock = (this.captureClock = context.createConstantSource());
    clock.offset.value = 0;
    clock.connect(this.captureDestination);
    clock.start();
    if (context.state === "suspended") void context.resume().catch(() => {});
    this.clipPlayer?.setCapture(this.captureDestination);
    for (const entry of [this.bgm, ...this.se, ...this.voices]) if (entry) this.tapEntry(entry);
    return this.captureDestination.stream;
  }

  endAudioCapture(): void {
    const destination = this.captureDestination;
    if (!destination) return;
    this.clipPlayer?.setCapture(undefined);
    this.captureClock?.stop();
    this.captureClock?.disconnect();
    this.captureClock = undefined;
    for (const node of this.captureNodes) {
      try {
        node.disconnect(destination);
      } catch {}
    }
    this.captureNodes.clear();
    for (const capture of this.mediaCaptures.values()) capture.dispose();
    this.mediaCaptures.clear();
    for (const track of destination.stream.getTracks()) track.stop();
    destination.disconnect();
    this.captureDestination = undefined;
    this.releaseCaptureDevice?.();
    this.releaseCaptureDevice = undefined;
  }

  audioStatus() {
    return {
      device: Howler.ctx?.state ?? "closed",
      channels: [this.bgm, ...this.se, ...this.voices]
        .flatMap((entry) => {
          if (!entry) return [];
          const howl = entry.howl as HowlExtended,
            node = howl._soundById(entry.howlId)?._node;
          const media = node instanceof HTMLMediaElement ? this.mediaCaptures.get(node) : undefined;
          const output =
            node instanceof HTMLMediaElement ? (media?.node ? media.gain : undefined) : (node as AudioNode | undefined);
          return [
            {
              name: entry.label.split("/").at(-1) || entry.label,
              category: entry.category,
              backend: howl._webAudio ? "Web Audio" : "HTML5",
              state: howl.state(),
              playing: howl.playing(entry.howlId),
              position: Number(howl.seek()) || 0,
              volume: Number(howl.volume()),
              captured: Boolean(output && this.captureNodes.has(output)),
            },
          ];
        })
        .concat(
          (this.clipPlayer?.snapshot() ?? []).map(({ clip, elapsedSeconds }) => ({
            name: clip.trackName,
            category: clip.category,
            backend: "Web Audio",
            state: "loaded" as const,
            playing: !this.transportPaused,
            position: elapsedSeconds,
            volume: clip.muted
              ? 0
              : this.effectiveVolume(clip.category) * clip.volume * clip.trackVolume *
                audioClipEnvelope(clip, elapsedSeconds),
            captured: Boolean(this.captureDestination),
          })),
        ),
    };
  }

  constructor(runtime: AdvSoundRuntime | null | undefined, state: AdvSoundState, resources?: StoryResourceResolver) {
    // Register Howler's gesture listeners as soon as a player exists. The
    // framework adapters also forward gestures for hosts that lazy-mount it.
    prepareStoryAudio();
    this.runtime = runtime || {};
    this.state = state;
    const defaults = runtime?.audio?.categoryVolumes || {};
    this.masterVolume = 1;
    this.categoryVolumes = new Map<AdvSoundCategory, number>([
      ["Bgm", clampVolume(defaults.Bgm, 0.7)],
      ["Se", clampVolume(defaults.Se, 1)],
      ["Voice", clampVolume(defaults.Voice, 1)],
    ]);
    this.userCategoryVolumes = new Map<AdvSoundCategory, number>([
      ["Bgm", 1],
      ["Se", 1],
      ["Voice", 1],
    ]);
    this.bgm = null;
    this.se = new Set<ManagedHowl>();
    this.seBySoundId = new Map<number, Set<ManagedHowl>>();
    this.voices = new Set<ManagedHowl>();
    this.pendingTimers = new Set<ReturnType<typeof setTimeout>>();
    this.movieSoundVolume = 1;
    this.lastBgmOrSeFrame = -1;
    this.frameStamp = 0;
    this.lastBgmLabel = "";
    this.lastSeLabel = "";
    this.warmHowls = new Map();
    this.warmHowlLoads = new Map();
    this.warmHowlCancels = new Map();
    this.episodeWarmKeys = new Set();
    this.resources = resources;
    this.episodeAudioSources = new Map();
    this.episodeAudioSourceLoads = new Map();
    this.episodeAudioLifecycle = new AbortController();
    this.disposing = false;
    this.nextPlayIdValue = 1;
    this.bgmFades = new Map();
    this.voicePlaybackCompletions = new Map();
    this.voicePlaybackWaiters = new Map();
    this.preparationPlan = (runtime?.audio?.preparationPlan ?? [])
      .filter(
        (entry) =>
          entry &&
          Number.isFinite(entry.index) &&
          entry.index >= 0 &&
          (entry.category === "Voice" || entry.category === "Se") &&
          entry.sound?.playableUrl,
      )
      .slice()
      .sort((left, right) => left.index - right.index);
    this.prepareForCommand(0);
  }

  setMovieSoundVolume(volume: number | undefined | null) {
    const next = Number(volume);
    this.movieSoundVolume = Number.isFinite(next) ? Math.max(0, Math.min(1, next)) : 1;
    this.exportAudio?.mixer.changeCategory(
      "Bgm",
      (entry) =>
        this.effectiveVolume(entry.sound, "Bgm") * (entry.clip ? entry.clip.volume * entry.clip.trackVolume : 1),
    );
    this.clipPlayer?.refreshVolumes();
    if (this.bgm) this.applyEntryVolume(this.bgm, 0);
  }

  advanceFrame() {
    this.frameStamp += 1;
    this.prepareForCommand(
      this.state.loading || !this.state.ready ? 0 : (this.state.currentCommand?.index ?? this.state.commandIndex ?? 0),
    );
  }

  /** Keep a small authored lookahead ready; encoded episode sources remain independent. */
  prepareForCommand(index: number): void {
    if (!this.preparationPlan.length || this.disposing) return;
    const next = Math.max(0, Math.floor(index));
    if (next === this.preparationIndex) return;
    this.preparationIndex = next;
    this.deferredUpcoming.clear();
    const keys = new Set<string>();
    for (const entry of this.preparationPlan) {
      if (entry.index < next || entry.category === "Bgm") continue;
      keys.add(audioWarmKey(entry.category, localPlaybackUrl(entry.sound.playableUrl, "audio")));
      if (keys.size >= 4) break;
    }
    this.upcomingKeys = keys;
    this.trimWarmHowls();
    this.pumpUpcoming();
  }

  private pumpUpcoming(): void {
    if (this.disposing) return;
    for (const entry of this.preparationPlan) {
      if (this.preparingUpcoming.size >= 2) break;
      const canonical = localPlaybackUrl(entry.sound.playableUrl, "audio");
      const key = audioWarmKey(entry.category, canonical);
      if (
        !this.upcomingKeys.has(key) ||
        this.deferredUpcoming.has(key) ||
        this.preparingUpcoming.has(key) ||
        this.warmHowls.has(key) ||
        !this.episodeAudioSources.has(canonical) ||
        [this.bgm, ...this.se, ...this.voices].some((active) => active?.sound?.playableUrl === canonical)
      )
        continue;
      this.preparingUpcoming.add(key);
      const generation = this.episodeAudioGeneration;
      void this.preloadSound(entry.sound, entry.category, this.episodeAudioLifecycle.signal)
        .catch(() => {
          if (generation === this.episodeAudioGeneration) this.deferredUpcoming.add(key);
        })
        .finally(() => {
          if (generation !== this.episodeAudioGeneration) return;
          this.preparingUpcoming.delete(key);
          this.pumpUpcoming();
        });
    }
  }

  isLastBgmOrSePlaybackFrame() {
    return this.frameStamp === this.lastBgmOrSeFrame;
  }

  updateLastBgmOrSePlaybackFrame() {
    this.lastBgmOrSeFrame = this.frameStamp;
  }

  dispose() {
    this.endAudioCapture();
    this.clipPlayer?.dispose();
    this.disposing = true;
    this.episodeAudioLifecycle.abort();
    for (const timer of this.pendingTimers) clearTimeout(timer);
    this.pendingTimers.clear();
    this.stopAllBgmImmediately();
    for (const entry of [...this.se, ...this.voices]) this.stopEntry(entry, 0);
    this.se.clear();
    this.seBySoundId.clear();
    this.voices.clear();
    for (const howl of this.warmHowls.values()) {
      try {
        howl.unload();
      } catch {}
    }
    this.warmHowls.clear();
    this.warmHowlLoads.clear();
    const abort = audioPreloadAbortError();
    for (const cancel of this.warmHowlCancels.values()) cancel(abort);
    this.warmHowlCancels.clear();
    this.episodeWarmKeys.clear();
    for (const source of this.episodeAudioSources.values()) source.release();
    this.episodeAudioSources.clear();
    this.episodeAudioSourceLoads.clear();
    this.upcomingKeys.clear();
    this.deferredUpcoming.clear();
    this.syncSessionSePlayIds();
  }

  effectiveVolume(soundOrName: string | AdvSoundDescriptor | null | undefined, categoryOverride?: AdvSoundCategory) {
    const category = categoryOverride ?? categoryKey(soundOrName);
    const authoredVolume = typeof soundOrName === "string" ? 1 : clampVolume(soundOrName?.volume, 1);
    const base =
      clampVolume(this.masterVolume, 1) *
      clampVolume(category ? this.categoryVolumes.get(category) : 1, 1) *
      clampVolume(category ? this.userCategoryVolumes.get(category) : 1, 1) *
      authoredVolume;
    return category === "Bgm" ? base * this.movieSoundVolume : base;
  }

  makeHowl(sound: AdvSoundDescriptor | null | undefined, category: AdvSoundCategory, loop = false): Howl | null {
    const canonical = localPlaybackUrl(sound?.playableUrl, "audio");
    if (!canonical) return null;
    const key = audioWarmKey(category, canonical);
    const warmed = this.warmHowls.get(key);
    if (warmed) {
      this.warmHowls.delete(key);
      try {
        warmed.loop(loop);
        warmed.rate(1);
        warmed.volume(this.effectiveVolume(sound, category));
      } catch {}
      return warmed;
    }
    if (this.episodeAudioSources.has(canonical)) this.episodeWarmKeys.add(key);
    const src = this.episodeAudioSources.get(canonical)?.url ?? canonical;
    return new Howl({
      src: [src],
      format: audioFormat(canonical),
      // BGM streams through HTMLMediaElement. Short, frequently overlapping
      // SE and voices use Web Audio and reuse the decoded buffer held by the
      // episode warm anchor.
      html5: category === "Bgm",
      loop,
      volume: this.effectiveVolume(sound, category),
    });
  }

  warmSound(
    sound: AdvSoundDescriptor | null | undefined,
    categoryValue: AdvSoundCategory | string = sound?.categoryName ?? "",
  ) {
    const category = categoryKey(categoryValue) || categoryKey(sound);
    if (!category || !sound?.playableUrl) return;
    void this.preloadSound(sound, category).catch(() => undefined);
  }

  /** Prepare a local encoded source without creating an audio decoder. */
  async prepareSoundSource(sound: AdvSoundDescriptor, signal?: AbortSignal): Promise<void> {
    const canonical = localPlaybackUrl(sound.playableUrl, "audio");
    if (this.exportAudio) {
      if (canonical) await this.exportAudio.mixer.prepare(canonical);
      return;
    }
    if (canonical) await this.resolveEpisodeAudioSource(canonical, signal);
    if (this.preparationIndex < 0) this.prepareForCommand(this.state.ready ? (this.state.commandIndex ?? 0) : 0);
    this.pumpUpcoming();
  }

  /**
   * Load one recyclable anchor for a distinct authored audio URL.
   * WebAudio anchors keep nearby SE/voice buffers in Howler's shared cache;
   * BGM anchors retain the streaming HTMLMediaElement and are consumed by play.
   */
  async preloadSound(
    sound: AdvSoundDescriptor,
    categoryValue: AdvSoundCategory | string,
    signal?: AbortSignal,
  ): Promise<void> {
    const category = categoryKey(categoryValue) || categoryKey(sound);
    if (!category || !sound.playableUrl) return;
    const generation = this.episodeAudioGeneration;
    const canonical = localPlaybackUrl(sound.playableUrl, "audio");
    const source = await this.resolveEpisodeAudioSource(canonical, signal);
    if (generation !== this.episodeAudioGeneration || this.disposing) {
      throw audioPreloadAbortError(canonical);
    }
    const src = source.url;
    if (category === "Bgm" && !canUseStoryHtml5Audio()) return;
    const key = audioWarmKey(category, canonical);
    if (this.preparationPlan.length && category !== "Bgm" && !this.upcomingKeys.has(key)) return;
    this.episodeWarmKeys.add(key);
    const pending = this.warmHowlLoads.get(key);
    if (pending) {
      await waitForAudioWarmup(pending, signal, canonical);
      return;
    }
    const resident = this.warmHowls.get(key);
    if (resident?.state() === "loaded") {
      this.warmHowls.delete(key);
      this.warmHowls.set(key, resident);
      return;
    }
    if (resident) {
      try {
        resident.unload();
      } catch {}
      this.warmHowls.delete(key);
    }
    const howl = new Howl({
      src: [src],
      format: audioFormat(canonical),
      html5: category === "Bgm",
      loop: category === "Bgm",
      volume: 0,
      preload: true,
    });
    this.warmHowls.set(key, howl);
    let cancelLoad: (error: Error) => void = () => undefined;
    const cancel = (error: Error = audioPreloadAbortError(canonical)): void => {
      cancelLoad(error);
      // A BGM warm Howl can be consumed by playback before its load completes.
      // Cancel its preparation waiter without unloading the active voice.
      if (!this.disposing && [this.bgm, ...this.se, ...this.voices].some((entry) => entry?.howl === howl)) return;
      try {
        howl.unload();
      } catch {}
    };
    const load = new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        const error = new Error(`ADV ${category} audio preparation timed out: ${canonical}`);
        error.name = "TimeoutError";
        cancel(error);
      }, AUDIO_LOAD_TIMEOUT_MS);
      const finish = (error?: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        howl.off("load", loaded);
        howl.off("loaderror", failed);
        if (error) reject(error);
        else resolve();
      };
      cancelLoad = (error: Error): void => finish(error);
      const loaded = (): void => finish();
      const failed = (_id: number, reason: unknown): void =>
        finish(
          new Error(`Unable to preload ADV ${category} audio: ${src}`, {
            cause: reason,
          }),
        );
      howl.once("load", loaded);
      howl.once("loaderror", failed);
      if (howl.state() === "loaded") finish();
      else if (howl.state() === "unloaded") howl.load();
    })
      .catch((error: unknown) => {
        if (this.warmHowls.get(key) === howl) {
          this.warmHowls.delete(key);
          this.episodeWarmKeys.delete(key);
        }
        if (![this.bgm, ...this.se, ...this.voices].some((entry) => entry?.howl === howl)) {
          try {
            howl.unload();
          } catch {}
        }
        throw error;
      })
      .finally(() => {
        if (this.warmHowlLoads.get(key) === load) {
          this.warmHowlLoads.delete(key);
        }
        if (this.warmHowlCancels.get(key) === cancel) {
          this.warmHowlCancels.delete(key);
        }
        this.trimWarmHowls();
      });
    this.warmHowlLoads.set(key, load);
    this.warmHowlCancels.set(key, cancel);
    await waitForAudioWarmup(load, signal, canonical);
  }

  /** Encoded episode files survive eviction; active playback owns its own Howl. */
  private trimWarmHowls(): void {
    const decodedSize = (key: string, howl: Howl): number => {
      if (key.startsWith("Bgm\u0000")) return 0;
      // A conservative stereo PCM estimate avoids reaching into Howler's
      // private global buffer cache. The count budget also bounds media nodes.
      const seconds = Number(howl.duration());
      return Number.isFinite(seconds) && seconds > 0
        ? seconds * (Number(Howler.ctx?.sampleRate) || 48_000) * 2 * Float32Array.BYTES_PER_ELEMENT
        : 0;
    };
    let decodedBytes = 0;
    for (const [key, howl] of this.warmHowls) decodedBytes += decodedSize(key, howl);
    const priority = [...this.upcomingKeys];
    const candidates = [...this.warmHowls].sort(
      ([left], [right]) =>
        Number(this.upcomingKeys.has(left)) - Number(this.upcomingKeys.has(right)) ||
        (this.upcomingKeys.has(left) ? priority.indexOf(right) - priority.indexOf(left) : 0),
    );
    for (const [key, howl] of candidates) {
      if (this.warmHowls.size <= MAXIMUM_WARM_HOWLS && decodedBytes <= MAXIMUM_WARM_DECODED_BYTES) break;
      if (this.warmHowlLoads.has(key)) continue;
      if ([this.bgm, ...this.se, ...this.voices].some((entry) => entry?.howl === howl)) continue;
      this.warmHowls.delete(key);
      if (this.upcomingKeys.has(key)) this.deferredUpcoming.add(key);
      this.episodeWarmKeys.delete(key);
      decodedBytes -= decodedSize(key, howl);
      try {
        howl.unload();
      } catch {}
    }
  }

  private async resolveEpisodeAudioSource(canonical: string, signal?: AbortSignal): Promise<EpisodeAudioSource> {
    const resident = this.episodeAudioSources.get(canonical);
    if (resident) {
      return waitForEpisodeAudioSource(Promise.resolve(resident), signal, canonical);
    }
    const pending = this.episodeAudioSourceLoads.get(canonical);
    if (pending) return waitForEpisodeAudioSource(pending, signal, canonical);
    const generation = this.episodeAudioGeneration;
    const lifecycle = this.episodeAudioLifecycle;
    const load = (
      this.resources
        ? this.resources.resolveRenderable(canonical, lifecycle.signal)
        : Promise.resolve({ url: canonical, release: () => undefined })
    )
      .then((source) => {
        if (this.disposing || lifecycle.signal.aborted || generation !== this.episodeAudioGeneration) {
          source.release();
          throw audioPreloadAbortError(canonical);
        }
        const existing = this.episodeAudioSources.get(canonical);
        if (existing) {
          source.release();
          return existing;
        }
        this.episodeAudioSources.set(canonical, source);
        return source;
      })
      .finally(() => {
        if (this.episodeAudioSourceLoads.get(canonical) === load) {
          this.episodeAudioSourceLoads.delete(canonical);
        }
      });
    this.episodeAudioSourceLoads.set(canonical, load);
    return waitForEpisodeAudioSource(load, signal, canonical);
  }

  /**
   * Cancel the current episode audio preparation attempt while preserving
   * sources and Howls that are already used by active playback. A later
   * preload starts with a fresh resolver signal and generation token.
   */
  cancelPreload(): void {
    this.episodeAudioGeneration += 1;
    const previousLifecycle = this.episodeAudioLifecycle;
    this.episodeAudioLifecycle = new AbortController();
    this.preparationIndex = -1;
    this.upcomingKeys.clear();
    this.preparingUpcoming.clear();
    this.deferredUpcoming.clear();
    previousLifecycle.abort(audioPreloadAbortError());

    const activeSources = new Set<string>();
    for (const entry of [this.bgm, ...this.se, ...this.voices]) {
      const playableUrl = entry?.sound?.playableUrl;
      if (!playableUrl) continue;
      try {
        const canonical = localPlaybackUrl(playableUrl, "audio");
        if (canonical) activeSources.add(canonical);
      } catch {
        // An already-created Howl remains usable even if runtime validation
        // changes while an old preparation attempt is being canceled.
      }
    }

    this.episodeAudioSourceLoads.clear();
    for (const [canonical, source] of this.episodeAudioSources) {
      if (activeSources.has(canonical)) continue;
      source.release();
      this.episodeAudioSources.delete(canonical);
    }

    const abort = audioPreloadAbortError();
    for (const cancel of this.warmHowlCancels.values()) cancel(abort);
    this.warmHowlCancels.clear();
    this.warmHowlLoads.clear();
    for (const howl of this.warmHowls.values()) {
      try {
        howl.unload();
      } catch {}
    }
    this.warmHowls.clear();
    this.episodeWarmKeys.clear();
  }

  getVoiceVolume() {
    return this.effectiveVolume({ categoryName: "Voice" });
  }

  createEntry(
    sound: AdvSoundDescriptor | null | undefined,
    category: AdvSoundCategory,
    loop = false,
  ): ManagedHowl | null {
    const howl = this.makeHowl(sound, category, loop);
    if (!howl) return null;
    const entry: ManagedHowl = {
      playId: this.nextPlayIdValue++,
      howlId: 0,
      soundId: soundId(sound),
      label: soundLabel(sound),
      category,
      sound: sound ?? null,
      howl,
      analyzer: null,
      stopTimer: null,
      cleanupTimer: null,
      loadTimer: null,
      stopping: false,
      playbackStarted: false,
      playbackSettled: false,
    };
    // Backfill the real audio duration onto the sound entry once the Howl loads,
    // so duration-based presentation logic works when the producer did not
    // precompute durationMs.
    // `entry.sound` is the same object the player holds in voices[]/bgm/se, so
    // maxSoundDurationSeconds picks this up.
    const fillDuration = (): void => {
      if (entry.loadTimer) clearTimeout(entry.loadTimer);
      entry.loadTimer = null;
      const duration = Number(howl.duration());
      if (Number.isFinite(duration) && duration > 0 && entry.sound) {
        (entry.sound as { durationMs?: number }).durationMs = Math.round(duration * 1000);
      }
    };
    if (howl.state() === "loaded") fillDuration();
    else {
      howl.once("load", fillDuration);
      entry.loadTimer = setTimeout(() => {
        if (entry.category === "Voice") this.settleVoicePlayback(entry.playId, "failed");
        this.forceStopEntry(entry, false);
      }, AUDIO_LOAD_TIMEOUT_MS);
    }
    const failed = (): void => {
      if (entry.playbackSettled) return;
      if (entry.category === "Voice") this.settleVoicePlayback(entry.playId, "failed");
      this.forceStopEntry(entry, false);
    };
    howl.once("loaderror", failed);
    howl.once("playerror", failed);
    howl.on("play", () => this.tapEntry(entry));
    return entry;
  }

  addSeEntry(entry: ManagedHowl) {
    this.se.add(entry);
    if (!this.seBySoundId.has(entry.soundId)) this.seBySoundId.set(entry.soundId, new Set<ManagedHowl>());
    this.seBySoundId.get(entry.soundId)?.add(entry);
    this.state.audio.se = entry.label;
    this.syncSessionSePlayIds();
  }

  addVoiceEntry(entry: ManagedHowl) {
    this.voices.add(entry);
    this.state.audio.voice = entry.label;
    const ids = this.state?.session?.currentVoicePlayIds;
    if (Array.isArray(ids)) ids.push(entry.playId);
  }

  removeEntry(entry: ManagedHowl) {
    entry.playbackSettled = true;
    this.clearBgmFade(entry);
    if (entry.stopTimer) clearTimeout(entry.stopTimer);
    if (entry.cleanupTimer) clearTimeout(entry.cleanupTimer);
    if (entry.loadTimer) clearTimeout(entry.loadTimer);
    try {
      entry.analyzer?.dispose();
    } catch {}
    entry.analyzer = null;
    entry.stopTimer = null;
    entry.cleanupTimer = null;
    entry.loadTimer = null;
    entry.howl.off();
    if (entry.category === "Bgm") {
      if (this.bgm === entry) this.bgm = null;
      if (!this.bgm) this.state.audio.bgm = "";
    } else if (entry.category === "Se") {
      this.se.delete(entry);
      const bucket = this.seBySoundId.get(entry.soundId);
      bucket?.delete(entry);
      if (bucket && !bucket.size) this.seBySoundId.delete(entry.soundId);
      if (!this.se.size) this.state.audio.se = "";
      this.syncSessionSePlayIds();
    } else {
      this.settleVoicePlayback(entry.playId, "stopped");
      this.voices.delete(entry);
      if (!this.voices.size) this.state.audio.voice = "";
    }
  }

  private settleVoicePlayback(playId: number, completion: VoicePlaybackCompletion): void {
    const id = Math.trunc(Number(playId) || 0);
    if (id <= 0 || this.voicePlaybackCompletions.has(id)) return;
    const entry = this.getVoicePlayback(id);
    if (entry) entry.playbackSettled = true;
    this.voicePlaybackCompletions.set(id, completion);
    while (this.voicePlaybackCompletions.size > 256) {
      const oldest = this.voicePlaybackCompletions.keys().next().value;
      if (typeof oldest !== "number") break;
      this.voicePlaybackCompletions.delete(oldest);
    }
    const waiters = this.voicePlaybackWaiters.get(id);
    this.voicePlaybackWaiters.delete(id);
    for (const resolve of waiters || []) resolve(completion);
  }

  private getVoicePlayback(playId: number): ManagedHowl | null {
    for (const entry of this.voices) {
      if (entry.playId === playId) return entry;
    }
    return null;
  }

  private observeVoicePlayback(entry: ManagedHowl): VoicePlaybackCompletion | "pending" {
    const howl = entry.howl as HowlExtended;
    try {
      const state = howl.state();
      if (state === "unloaded") return "failed";
      const sound = entry.howlId > 0 ? howl._soundById(entry.howlId) : null;
      if (!sound) {
        if (state === "loaded") return "failed";
        return "pending";
      }

      const seek = Number(howl.seek(entry.howlId || undefined));
      const duration = Number(howl.duration(entry.howlId || undefined));
      const hasPlaybackPosition = Number.isFinite(seek) && seek >= 0;
      const reachedNaturalEnd =
        entry.playbackStarted &&
        hasPlaybackPosition &&
        Number.isFinite(duration) &&
        duration > 0 &&
        sound._paused !== false &&
        seek >= Math.max(0, duration - 0.005);

      // Howler sets `_ended = false` before queueing an unloaded sound and
      // restores it after end, stop, or playback failure. We separately record
      // a real start so a lost play-error callback is not mistaken for speech.
      if (sound._ended === true || reachedNaturalEnd) return entry.playbackStarted ? "ended" : "failed";
      if (sound._paused === false) {
        entry.playbackStarted = true;
        return "pending";
      }

      const hasQueuedPlay = howl._queue?.some((task) => task?.event === "play") ?? false;
      if (state === "loaded" && howl._playLock === false && !hasQueuedPlay) return "failed";
    } catch {}
    return "pending";
  }

  /**
   * Waits for the exact voice instances owned by one ADV command. Natural
   * Howler `end` events are the completion source; stop/error and scope loss
   * release the wait without pretending that playback completed normally.
   */
  waitForVoicePlayback(playIds: readonly number[], options: WaitForVoicePlaybackOptions = {}): Promise<boolean> {
    if (this.exportAudio) return this.exportAudio.mixer.waitForVoices(playIds, options);
    const ids = [...new Set(playIds.map((value) => Math.trunc(Number(value) || 0)).filter((value) => value > 0))];
    if (!ids.length) return Promise.resolve(true);
    if (
      options.signal?.aborted ||
      options.scopeSignal?.aborted ||
      (options.isScopeCurrent && !options.isScopeCurrent())
    ) {
      return Promise.resolve(false);
    }

    return new Promise<boolean>((resolve) => {
      const pending = new Set(ids);
      const subscriptions: Array<readonly [number, (completion: VoicePlaybackCompletion) => void]> = [];
      let observationTimer: ReturnType<typeof setTimeout> | null = null;
      let settled = false;
      let allCompletedNaturally = true;

      const cleanup = (): void => {
        if (observationTimer) clearTimeout(observationTimer);
        observationTimer = null;
        options.signal?.removeEventListener("abort", abort);
        options.scopeSignal?.removeEventListener("abort", abort);
        for (const [id, listener] of subscriptions) {
          const waiters = this.voicePlaybackWaiters.get(id);
          waiters?.delete(listener);
          if (waiters && !waiters.size) this.voicePlaybackWaiters.delete(id);
        }
      };
      const finish = (completedNaturally: boolean): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(completedNaturally);
      };
      const abort = (): void => finish(false);
      const onCompletion = (id: number, completion: VoicePlaybackCompletion): void => {
        if (settled) return;
        if (completion !== "ended") allCompletedNaturally = false;
        pending.delete(id);
        if (!pending.size) finish(allCompletedNaturally);
      };
      const observePendingPlayback = (): void => {
        if (settled) return;
        if (options.isScopeCurrent && !options.isScopeCurrent()) {
          finish(false);
          return;
        }
        for (const id of [...pending]) {
          const completed = this.voicePlaybackCompletions.get(id);
          if (completed) {
            onCompletion(id, completed);
            continue;
          }
          const entry = this.getVoicePlayback(id);
          const observation = entry ? this.observeVoicePlayback(entry) : "stopped";
          if (observation !== "pending") {
            this.settleVoicePlayback(id, observation);
            if (entry) this.forceStopEntry(entry);
          }
        }
        if (!settled) observationTimer = setTimeout(observePendingPlayback, 100);
      };

      options.signal?.addEventListener("abort", abort, { once: true });
      options.scopeSignal?.addEventListener("abort", abort, { once: true });
      for (const id of ids) {
        const completed = this.voicePlaybackCompletions.get(id);
        if (completed) {
          onCompletion(id, completed);
          continue;
        }
        if (!this.getVoicePlayback(id)) {
          allCompletedNaturally = false;
          pending.delete(id);
          continue;
        }
        const listener = (completion: VoicePlaybackCompletion): void => onCompletion(id, completion);
        const waiters = this.voicePlaybackWaiters.get(id) || new Set<(completion: VoicePlaybackCompletion) => void>();
        waiters.add(listener);
        this.voicePlaybackWaiters.set(id, waiters);
        subscriptions.push([id, listener]);
      }
      if (!settled && !pending.size) finish(allCompletedNaturally);
      if (!settled && (options.signal?.aborted || options.scopeSignal?.aborted)) finish(false);
      if (!settled) observePendingPlayback();
    });
  }

  syncSessionSePlayIds() {
    const ids = this.state?.session?.sePlayIds;
    if (Array.isArray(ids)) {
      ids.length = 0;
      ids.push(...[...this.se].map((entry) => entry.playId));
    }
  }

  stopEntry(entry?: ManagedHowl | null, fadeSeconds = 0) {
    if (!entry) return;
    const fade = finiteSeconds(fadeSeconds, 0);
    if (entry.stopTimer) {
      clearTimeout(entry.stopTimer);
      entry.stopTimer = null;
    }
    if (entry.stopping && fade > 0) return;
    entry.stopping = true;
    if (fade > 0) {
      try {
        const from = Number(entry.howl.volume()) || 0;
        if (entry.category === "Bgm") this.startBgmFade(entry, from, 0, fade, "silence");
        else entry.howl.fade(from, 0, fade * 1000);
        entry.cleanupTimer = setTimeout(() => this.forceStopEntry(entry), fade * 1000 + 80);
        return;
      } catch {}
    }
    this.forceStopEntry(entry);
  }

  forceStopEntry(entry: ManagedHowl, recycle = true) {
    if (entry.category === "Voice") this.settleVoicePlayback(entry.playId, "stopped");
    try {
      entry.howl.stop();
      if (!recycle || !this.returnEntryToWarmPool(entry)) entry.howl.unload();
    } catch {}
    this.removeEntry(entry);
    this.trimWarmHowls();
  }

  private returnEntryToWarmPool(entry: ManagedHowl): boolean {
    if (this.disposing) return false;
    const canonical = localPlaybackUrl(entry.sound?.playableUrl, "audio");
    const key = audioWarmKey(entry.category, canonical);
    if (!canonical || !this.episodeWarmKeys.has(key)) return false;
    const existing = this.warmHowls.get(key);
    if (existing && existing !== entry.howl) return false;
    if (entry.howl.state() !== "loaded") return false;
    try {
      entry.howl.loop(entry.category === "Bgm");
      entry.howl.volume(0);
      this.warmHowls.set(key, entry.howl);
      this.trimWarmHowls();
      return true;
    } catch {
      return false;
    }
  }

  applyEntryVolume(entry: ManagedHowl, fadeSeconds = 0) {
    const target = this.effectiveVolume(entry.sound, entry.category);
    try {
      if (fadeSeconds > 0) {
        const from = Number(entry.howl.volume()) || 0;
        if (entry.category === "Bgm") this.startBgmFade(entry, from, target, fadeSeconds, "effective-volume");
        else entry.howl.fade(from, target, fadeSeconds * 1000);
      } else {
        if (entry.category === "Bgm") this.clearBgmFade(entry);
        entry.howl.volume(target);
      }
    } catch {}
  }

  private clearBgmFade(entry: ManagedHowl): void {
    const fade = this.bgmFades.get(entry);
    if (!fade) return;
    if (fade.completionTimer) clearTimeout(fade.completionTimer);
    fade.completionTimer = null;
    this.bgmFades.delete(entry);
  }

  private scheduleBgmFadeCompletion(entry: ManagedHowl, fade: BgmFadeState): void {
    if (fade.completionTimer) clearTimeout(fade.completionTimer);
    if (fade.target === "silence") {
      fade.completionTimer = null;
      return;
    }
    const remaining = Math.max(0, fade.endsAtMilliseconds - monotonicMilliseconds());
    fade.completionTimer = setTimeout(() => {
      if (this.bgmFades.get(entry) !== fade) return;
      fade.completionTimer = null;
      this.bgmFades.delete(entry);
    }, remaining);
  }

  private startBgmFade(
    entry: ManagedHowl,
    from: number,
    to: number,
    durationSeconds: number,
    target: BgmFadeState["target"],
  ): void {
    this.clearBgmFade(entry);
    const durationMilliseconds = finiteSeconds(durationSeconds, 0) * 1000;
    entry.howl.fade(from, to, durationMilliseconds);
    const fade: BgmFadeState = {
      target,
      endsAtMilliseconds: monotonicMilliseconds() + durationMilliseconds,
      completionTimer: null,
    };
    this.bgmFades.set(entry, fade);
    this.scheduleBgmFadeCompletion(entry, fade);
  }

  private stopAllBgmImmediately(): void {
    const entries = new Set<ManagedHowl>(this.bgmFades.keys());
    if (this.bgm) entries.add(this.bgm);
    this.bgm = null;
    this.state.audio.bgm = "";
    for (const entry of entries) this.forceStopEntry(entry);
  }

  private retargetBgmFades(previousGain: number, nextGain: number): void {
    const now = monotonicMilliseconds();
    for (const [entry, fade] of [...this.bgmFades]) {
      const remaining = Math.max(0, fade.endsAtMilliseconds - now);
      if (remaining <= 0) {
        if (fade.target === "silence") this.forceStopEntry(entry);
        else {
          this.clearBgmFade(entry);
          this.applyEntryVolume(entry, 0);
        }
        continue;
      }
      try {
        const current = Math.max(0, Number(entry.howl.volume()) || 0);
        const scaledCurrent = previousGain > 0 ? current * (nextGain / previousGain) : 0;
        const target = fade.target === "silence" ? 0 : this.effectiveVolume(entry.sound, entry.category);
        entry.howl.fade(scaledCurrent, target, remaining);
        this.scheduleBgmFadeCompletion(entry, fade);
      } catch {}
    }
  }

  scheduleTimer(seconds: number, callback: () => void) {
    const delay = finiteSeconds(seconds, 0);
    if (delay <= 0) {
      callback();
      return null;
    }
    const timer = setTimeout(() => {
      this.pendingTimers.delete(timer);
      callback();
    }, delay * 1000);
    this.pendingTimers.add(timer);
    return timer;
  }

  playBgm(sound: AdvSoundDescriptor | null | undefined, fadeSeconds = 0, startTimeSeconds = 0, playbackRate = 1) {
    if (!sound?.playableUrl) return null;
    if (this.exportAudio) {
      const url = localPlaybackUrl(sound.playableUrl, "audio");
      const { mixer, bgm } = this.exportAudio;
      if (
        bgm?.isPlaying() &&
        bgm.sound?.playableUrl === sound.playableUrl &&
        !startTimeSeconds &&
        bgm.rate === playbackRate
      ) {
        mixer.changeGain(bgm, this.effectiveVolume(sound, "Bgm"), fadeSeconds);
        return bgm;
      }
      this.stopBgm(fadeSeconds);
      return (this.exportAudio.bgm = mixer.play({
        url,
        category: "Bgm",
        sound,
        gain: this.effectiveVolume(sound, "Bgm"),
        offset: startTimeSeconds,
        fade: fadeSeconds,
        loop: true,
        rate: playbackRate,
      }));
    }
    const label = soundLabel(sound);
    if (this.isLastBgmOrSePlaybackFrame() && this.lastBgmSource === sound.playableUrl) return this.bgm;
    this.lastBgmLabel = label;
    this.lastBgmSource = sound.playableUrl;
    this.updateLastBgmOrSePlaybackFrame();

    if (this.bgm && this.bgm.sound?.playableUrl === sound.playableUrl) {
      this.bgm.sound = sound;
      this.state.audio.bgm = label;
      this.applyEntryVolume(this.bgm, finiteSeconds(fadeSeconds, 0));
      this.bgm.howl.rate(playbackRate, this.bgm.howlId || undefined);
      const start = finiteSeconds(startTimeSeconds, 0);
      if (start > 0) {
        try {
          const seconds = Number(this.bgm.howl.duration());
          this.bgm.howl.seek(seconds > 0 ? start % seconds : start, this.bgm.howlId || undefined);
        } catch {}
      }
      return this.bgm;
    }

    this.stopBgm(fadeSeconds);
    const entry = this.createEntry(sound, "Bgm", true);
    if (!entry) return null;
    this.bgm = entry;
    entry.howl.rate(playbackRate);
    this.state.audio.bgm = entry.label;
    const target = this.effectiveVolume(sound, "Bgm");
    const start = finiteSeconds(startTimeSeconds, 0);
    if (start > 0) {
      entry.howl.once("play", (id: number) => {
        try {
          const seconds = Number(entry.howl.duration());
          entry.howl.seek(seconds > 0 ? start % seconds : start, Number.isFinite(id) ? id : entry.howlId || undefined);
        } catch {}
      });
    }
    if (fadeSeconds > 0) {
      entry.howl.volume(0);
      entry.howlId = Number(entry.howl.play()) || 0;
      this.startBgmFade(entry, 0, target, fadeSeconds, "effective-volume");
    } else {
      entry.howl.volume(target);
      entry.howlId = Number(entry.howl.play()) || 0;
    }
    if (start > 0) {
      try {
        const seconds = Number(entry.howl.duration());
        entry.howl.seek(seconds > 0 ? start % seconds : start, entry.howlId || undefined);
      } catch {}
    }
    return entry;
  }

  stopBgm(fadeSeconds = 0) {
    if (this.exportAudio) {
      if (this.exportAudio.bgm) this.exportAudio.mixer.stop(this.exportAudio.bgm, fadeSeconds);
      this.exportAudio.bgm = undefined;
      return;
    }
    const entry = this.bgm;
    this.bgm = null;
    this.state.audio.bgm = "";
    if (entry) this.stopEntry(entry, fadeSeconds);
  }

  playSe(sound: AdvSoundDescriptor | null | undefined, options: SePlayOptions = {}) {
    const delaySeconds = finiteSeconds(options.delaySeconds, 0);
    if (this.exportAudio) {
      const { clock, mixer } = this.exportAudio;
      if (delaySeconds > 0) {
        clock.schedule(delaySeconds, () => this.playSe(sound, { ...options, delaySeconds: 0 }));
        return null;
      }
      if (!sound?.playableUrl) return null;
      const entry = mixer.play({
        url: localPlaybackUrl(sound.playableUrl, "audio"),
        category: "Se",
        sound,
        gain: this.effectiveVolume(sound, "Se"),
        loop: sound.isLoop,
        offset: options.offsetSeconds,
        rate: options.playbackRate,
      });
      this.scheduleSoundAutoStop(
        entry,
        finiteSeconds(options.durationSeconds, 0),
        finiteSeconds(options.fadeOutSeconds, 0),
      );
      return entry;
    }
    if (delaySeconds > 0) {
      this.scheduleTimer(delaySeconds, () => this.playSe(sound, { ...options, delaySeconds: 0 }));
      return null;
    }

    if (!sound?.playableUrl) return null;
    const label = soundLabel(sound);
    if (this.isLastBgmOrSePlaybackFrame() && this.lastSeLabel === label) return null;
    this.lastSeLabel = label;
    this.updateLastBgmOrSePlaybackFrame();

    const entry = this.createEntry(sound, "Se", Boolean(sound?.isLoop));
    if (!entry) return null;
    this.addSeEntry(entry);
    entry.howl.once("end", () => {
      if (entry.playbackSettled) return;
      if (!entry.stopping) this.removeEntry(entry);
      try {
        if (!this.returnEntryToWarmPool(entry)) entry.howl.unload();
      } catch {}
    });
    if (options.playbackRate !== undefined) entry.howl.rate(options.playbackRate);
    const id = entry.howl.play();
    if (options.offsetSeconds) entry.howl.seek(options.offsetSeconds, id);

    const durationSeconds = finiteSeconds(options.durationSeconds, 0);
    if (durationSeconds > 0)
      this.scheduleSoundAutoStop(entry, durationSeconds, finiteSeconds(options.fadeOutSeconds, 0));
    return entry;
  }

  scheduleSoundAutoStop(
    entry: ManagedHowl | OfflineStageSound,
    durationSeconds: number,
    fadeOutSeconds = 0,
    onStop?: () => void,
  ) {
    if ("offline" in entry) {
      if (!this.exportAudio) return;
      const { clock, mixer } = this.exportAudio;
      if (entry.autoStop !== undefined) clock.cancel(entry.autoStop);
      if (durationSeconds > 0)
        entry.autoStop = clock.schedule(durationSeconds, () => {
          mixer.stop(entry, fadeOutSeconds);
          onStop?.();
        });
      return;
    }
    if (entry.stopTimer) clearTimeout(entry.stopTimer);
    const duration = finiteSeconds(durationSeconds, 0);
    if (duration <= 0) {
      entry.stopTimer = null;
      return;
    }
    entry.stopTimer = setTimeout(() => {
      entry.stopTimer = null;
      this.stopEntry(entry, fadeOutSeconds);
      onStop?.();
    }, duration * 1000);
  }

  stopSe(soundOrId?: number | AdvSoundDescriptor | null, fadeSeconds = 0, delaySeconds = 0) {
    const delay = finiteSeconds(delaySeconds, 0);
    if (this.exportAudio) {
      if (delay > 0) this.exportAudio.clock.schedule(delay, () => this.stopSe(soundOrId, fadeSeconds));
      else
        this.exportAudio.mixer.stopSoundEffect(
          typeof soundOrId === "number" ? Math.trunc(soundOrId) : soundId(soundOrId),
          fadeSeconds,
        );
      return;
    }
    if (delay > 0) {
      this.scheduleTimer(delay, () => this.stopSe(soundOrId, fadeSeconds, 0));
      return;
    }
    const id = typeof soundOrId === "number" ? Math.trunc(soundOrId) : soundId(soundOrId);
    const entries = id ? [...(this.seBySoundId.get(id) || [])] : [...this.se];
    for (const entry of entries) this.stopEntry(entry, fadeSeconds);
  }

  playVoice(sound: AdvSoundDescriptor | null | undefined, window?: NativeSoundWindow) {
    if (this.exportAudio) {
      if (!sound?.playableUrl) return null;
      const entry = this.exportAudio.mixer.play({
        url: localPlaybackUrl(sound.playableUrl, "audio"),
        category: "Voice",
        sound,
        gain: this.effectiveVolume(sound, "Voice"),
        offset: window?.offsetSeconds,
        rate: window?.playbackRate,
      });
      if (window?.durationSeconds) this.scheduleSoundAutoStop(entry, window.durationSeconds);
      return entry;
    }
    const entry = this.createEntry(sound, "Voice", false);
    if (!entry) return null;
    this.addVoiceEntry(entry);
    entry.howl.once("end", () => {
      if (entry.playbackSettled) return;
      this.settleVoicePlayback(entry.playId, "ended");
      if (!entry.stopping) this.removeEntry(entry);
      try {
        if (!this.returnEntryToWarmPool(entry)) entry.howl.unload();
      } catch {}
    });
    const fail = (): void => {
      this.settleVoicePlayback(entry.playId, "failed");
      this.removeEntry(entry);
      try {
        entry.howl.unload();
      } catch {}
    };
    const markPlaybackStarted = (): void => {
      if (entry.playbackSettled) return;
      const howl = entry.howl as HowlExtended;
      const active = entry.howlId > 0 ? howl._soundById(entry.howlId) : null;
      if (active?._paused === false && active._ended !== true) {
        entry.playbackStarted = true;
      }
    };
    entry.howl.once("load", markPlaybackStarted);
    entry.howl.once("play", (id: number) => {
      if (entry.playbackSettled) return;
      entry.howlId = Number.isFinite(id) ? id : entry.howlId;
      entry.playbackStarted = true;
      entry.analyzer = attachVoiceAnalyzer(entry);
    });
    try {
      if (window) entry.howl.rate(window.playbackRate);
      const howlId = entry.howl.play();
      entry.howlId = Number.isFinite(howlId) ? howlId : 0;
      if (window?.offsetSeconds) entry.howl.seek(window.offsetSeconds, entry.howlId || undefined);
      if (window?.durationSeconds) this.scheduleSoundAutoStop(entry, window.durationSeconds);
      markPlaybackStarted();
      entry.analyzer = attachVoiceAnalyzer(entry);
    } catch {
      fail();
      return null;
    }
    return entry;
  }

  stopVoices() {
    if (this.exportAudio) {
      this.exportAudio.mixer.stopCategory("Voice");
      return;
    }
    for (const entry of [...this.voices]) this.stopEntry(entry, 0);
    this.voices.clear();
    this.state.audio.voice = "";
    const ids = this.state?.session?.currentVoicePlayIds;
    if (Array.isArray(ids)) ids.length = 0;
  }

  /** Stops the exact voice instances owned by one command without touching concurrent dialogue. */
  stopVoicePlaybacks(playIds: readonly number[]) {
    const ids = new Set(playIds.map((value) => Math.trunc(Number(value) || 0)).filter((value) => value > 0));
    if (!ids.size) return;
    if (this.exportAudio) {
      this.exportAudio.mixer.stopCategory("Voice", 0, ids);
      return;
    }
    for (const entry of [...this.voices]) {
      if (ids.has(entry.playId)) this.stopEntry(entry, 0);
    }
  }

  /** Transient SE/voice/timers cannot be resumed at an exact audio playhead. */
  get isSeekSnapshotSafe(): boolean {
    return this.se.size === 0 && this.voices.size === 0 && this.pendingTimers.size === 0 && this.bgmFades.size === 0;
  }

  setMasterVolume(nextVolume: number): void {
    const previous = clampVolume(this.masterVolume, 1);
    const next = clampVolume(nextVolume, previous);
    if (next === previous) return;
    this.masterVolume = next;
    this.clipPlayer?.refreshVolumes();

    if (this.bgm && !this.bgmFades.has(this.bgm)) this.applyEntryVolume(this.bgm, 0);
    for (const entry of this.se) if (!entry.stopping) this.applyEntryVolume(entry, 0);
    for (const entry of this.voices) if (!entry.stopping) this.applyEntryVolume(entry, 0);
    this.retargetBgmFades(previous, next);
  }

  setCategoryVolume(
    categoryValue: string | AdvSoundDescriptor | null | undefined,
    nextVolume: number | undefined | null,
    fadeSeconds = 0,
  ) {
    const category = categoryKey(categoryValue);
    if (!category) return;
    const previous = this.categoryVolumes.get(category) ?? 1;
    const value = clampVolume(nextVolume, previous);
    this.categoryVolumes.set(category, value);
    if (this.exportAudio) {
      this.exportAudio.mixer.changeCategory(
        category,
        (entry) =>
          this.effectiveVolume(entry.sound, category) * (entry.clip ? entry.clip.volume * entry.clip.trackVolume : 1),
        fadeSeconds,
      );
      return;
    }
    this.clipPlayer?.refreshVolumes();
    if (category === "Bgm" && value !== previous) this.retargetBgmFades(previous, value);
    const entries: ManagedHowl[] = [];
    if (category === "Bgm" && this.bgm && !this.bgmFades.has(this.bgm)) entries.push(this.bgm);
    if (category === "Se") entries.push(...this.se);
    if (category === "Voice") entries.push(...this.voices);
    const fade = finiteSeconds(fadeSeconds, 0);
    for (const entry of entries) this.applyEntryVolume(entry, fade);
  }

  getCategoryVolume(category: "Bgm" | "Voice"): number {
    return this.categoryVolumes.get(category) ?? 1;
  }

  /** Browser/user gain is intentionally outside authored SoundVolume state. */
  setUserCategoryVolume(categoryValue: string | AdvSoundDescriptor | null | undefined, nextVolume: number): void {
    const category = categoryKey(categoryValue);
    if (!category) return;
    const previous = this.userCategoryVolumes.get(category) ?? 1;
    const next = clampVolume(nextVolume, previous);
    if (next === previous) return;
    this.userCategoryVolumes.set(category, next);
    this.clipPlayer?.refreshVolumes();
    if (category === "Bgm") this.retargetBgmFades(previous, next);
    const entries: ManagedHowl[] = [];
    if (category === "Bgm" && this.bgm && !this.bgmFades.has(this.bgm)) entries.push(this.bgm);
    if (category === "Se") entries.push(...this.se);
    if (category === "Voice") entries.push(...this.voices);
    for (const entry of entries) this.applyEntryVolume(entry, 0);
  }

  stopTransientForSeek(): void {
    this.clipPlayer?.stopAll();
    for (const timer of this.pendingTimers) clearTimeout(timer);
    this.pendingTimers.clear();
    this.stopVoices();
    this.stopSe();
  }

  /** Stop old-scene audio before an asynchronous visual checkpoint restore. */
  suspendForSeek(): void {
    this.stopTransientForSeek();
    this.stopAllBgmImmediately();
  }

  createSnapshot(): AdvSoundSnapshot {
    let bgmPositionSeconds = 0;
    // BGM entries are looped and have no paused state in ADV. Howler's
    // `playing()` remains false while an HTML5 source is still loading, so it
    // cannot represent the authored intent at a just-executed Bgm boundary.
    const bgmPlaying = Boolean(this.bgm && !this.bgm.stopping);
    if (this.bgm) {
      try {
        bgmPositionSeconds = finiteSeconds(Number(this.bgm.howl.seek()), 0);
      } catch {}
    }
    return {
      clips: this.clipPlayer?.snapshot(),
      bgm: clonePlain(this.bgm?.sound || null),
      bgmPositionSeconds,
      bgmPlaying,
      movieSoundVolume: this.movieSoundVolume,
      categoryVolumes: [...this.categoryVolumes.entries()],
      frameStamp: this.frameStamp,
      lastBgmOrSeFrame: this.lastBgmOrSeFrame,
      lastBgmLabel: this.lastBgmLabel,
      lastBgmSource: this.lastBgmSource,
      lastSeLabel: this.lastSeLabel,
    };
  }

  async restoreSnapshot(snapshotValue: unknown, signal?: AbortSignal): Promise<void> {
    const snapshot = snapshotValue as Partial<AdvSoundSnapshot> | null;
    this.clipPlayer?.stopAll();
    for (const entry of snapshot?.clips ?? [])
      void this.audioClips.play(entry.clip, entry.elapsedSeconds).catch(() => {});
    for (const timer of this.pendingTimers) clearTimeout(timer);
    this.pendingTimers.clear();
    this.stopVoices();
    this.stopSe();
    this.movieSoundVolume = clampVolume(snapshot?.movieSoundVolume, 1);
    if (Array.isArray(snapshot?.categoryVolumes)) this.categoryVolumes = new Map(snapshot.categoryVolumes);
    // Restore through a dedicated path so the command-frame duplicate guard
    // cannot swallow BGM on a newly rebuilt player.
    this.stopAllBgmImmediately();
    if (snapshot?.bgm?.playableUrl) {
      const sound = clonePlain(snapshot.bgm);
      await this.prepareSoundSource(sound, signal);
      if (this.disposing) return;
      signal?.throwIfAborted();
      const entry = this.createEntry(sound, "Bgm", true);
      if (entry) {
        this.bgm = entry;
        this.state.audio.bgm = entry.label;
        entry.howl.volume(this.effectiveVolume(sound, "Bgm"));
        entry.howlId = Number(entry.howl.play()) || 0;
        const position = finiteSeconds(snapshot.bgmPositionSeconds, 0);
        if (position > 0) {
          try {
            entry.howl.seek(position, entry.howlId || undefined);
          } catch {}
        }
        if (snapshot.bgmPlaying === false) {
          try {
            entry.howl.pause(entry.howlId || undefined);
          } catch {}
        }
      }
    }
    this.frameStamp = Math.max(0, Math.trunc(Number(snapshot?.frameStamp) || 0));
    this.lastBgmOrSeFrame = Number.isFinite(Number(snapshot?.lastBgmOrSeFrame))
      ? Math.trunc(Number(snapshot?.lastBgmOrSeFrame))
      : -1;
    this.lastBgmLabel = String(snapshot?.lastBgmLabel || "");
    this.lastBgmSource = String(snapshot?.lastBgmSource ?? snapshot?.bgm?.playableUrl ?? "");
    this.lastSeLabel = String(snapshot?.lastSeLabel || "");
  }
}
