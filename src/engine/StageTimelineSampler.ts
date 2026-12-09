import { StageFrameClock } from "../core/StageFrameClock";
import { delaySeconds } from "../core/time";
import type { StorySceneBackend } from "../rendering/StorySceneBackend";
import type { AdvCommand } from "../types/AdvRuntime";
import type { VegaPlayerHandle } from "../web-entry";
import type { OfflineStageAudio } from "../sound/OfflineStageAudio";
import { hasStageCards, hasStageDialogue, paintStageDialogue, stageSubtitleText } from "./SubtitleOverlay";

type FrameSurface = ReturnType<NonNullable<StorySceneBackend["createFrameCapture"]>>;

/** A forward-running sample transport with its own player, clock, and mixer. */
export class StageTimelineSampler {
  private controller = new AbortController();
  private clock = new StageFrameClock(this.controller.signal);
  private surface?: FrameSurface;
  private overlay?: HTMLCanvasElement;
  private audio?: OfflineStageAudio;
  private playback?: Promise<void>;
  private restoreClock?: () => void;
  private failure?: { error: unknown };
  private position = 0;
  private disposed = false;

  constructor(
    private readonly handle: Pick<VegaPlayerHandle, "player" | "dispose">,
    private readonly mount: HTMLElement,
  ) {}

  start(command: AdvCommand, width: number, height: number, transparentBackground = false): void {
    const { player } = this.handle;
    const { clock, controller } = this;
    if (!player.SceneRoot.createFrameCapture) throw new Error("Timeline preview is unavailable in this renderer");
    this.restoreClock = player.beginFrameExport(clock);
    const audio = player.SoundManager.beginFrameExport(clock, false);
    this.audio = audio;
    this.surface = player.SceneRoot.createFrameCapture(
      { width, height, transparentBackground },
      {
        signal: controller.signal,
        nowSeconds: () => clock.nowSeconds(),
        hold: (resource) => clock.hold(resource),
        wait: (seconds, signal) => delaySeconds(seconds, signal ?? controller.signal, clock.scheduleDelay),
        playVideoAudio: (source, offset, rate) => audio.playVideo(source, offset, rate),
      },
    );
    player.setPreviewChoiceRoute([]);
    if (!player.Model.isAutoPlay) player.toggleAuto();
    player.resume();
    this.playback = player.executePreviewCommands([command], controller.signal).catch((error) => {
      if (!controller.signal.aborted) this.failure = { error };
    });
  }

  get seconds(): number {
    return this.position;
  }

  monitorAudio(enabled: boolean): void {
    this.audio?.monitor(enabled);
  }

  get subtitleText(): string {
    return stageSubtitleText(this.handle.player);
  }

  async captureAt(seconds: number, signal: AbortSignal, includeDialogue = true): Promise<HTMLCanvasElement> {
    const surface = this.surface;
    if (!surface || this.disposed || seconds < this.position) throw new Error("Timeline preview is unavailable");
    await this.clock.settle();
    while (this.position < seconds - 1e-9) {
      signal.throwIfAborted();
      const next = Math.min(seconds, this.position + 1 / 60);
      surface.advance(next - this.position);
      await this.clock.advanceTo(next);
      this.position = next;
      if (this.failure) throw this.failure.error;
    }
    if (this.failure) throw this.failure.error;
    signal.throwIfAborted();
    const error = this.handle.player.state.error;
    if (error) throw new Error(error);
    await surface.capture();
    if (includeDialogue ? !hasStageDialogue(this.handle.player) : !hasStageCards(this.handle.player)) return surface.canvas;
    const canvas = (this.overlay ??= this.mount.ownerDocument.createElement("canvas"));
    if (canvas.width !== surface.canvas.width) canvas.width = surface.canvas.width;
    if (canvas.height !== surface.canvas.height) canvas.height = surface.canvas.height;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Stage capture is unavailable");
    context.clearRect(0, 0, canvas.width, canvas.height);
    context.drawImage(surface.canvas, 0, 0);
    await paintStageDialogue(context, this.handle.player, !includeDialogue);
    return canvas;
  }

  private async stopCapture(): Promise<void> {
    this.audio?.closeMonitor();
    // A paused frame clock cannot complete dialogue waits or scene tweens.
    // Release their owners before joining the command group.
    if (this.playback) this.handle.player.unblockForSeek();
    this.controller.abort();
    await this.playback;
    this.clock.close();
    this.surface?.dispose();
    this.handle.player.SoundManager.endFrameExport();
    this.restoreClock?.();
    this.playback = undefined;
    this.surface = undefined;
    this.audio = undefined;
    this.restoreClock = undefined;
  }

  /** Retain loaded models and textures while restoring the original shared stage. */
  async rewind(commandIndex: number, signal: AbortSignal): Promise<void> {
    const { player } = this.handle;
    const command = player.story.commands?.[commandIndex];
    if (!command?.commandGroup || !this.surface) throw new Error("Select a timeline to preview");
    const { width, height } = this.surface.canvas;
    await this.stopCapture();
    signal.throwIfAborted();
    await player.replayFromStartTo(commandIndex);
    signal.throwIfAborted();
    this.controller = new AbortController();
    this.clock = new StageFrameClock(this.controller.signal);
    this.position = 0;
    this.failure = undefined;
    this.start(command, width, height);
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.overlay = undefined;
    try {
      await this.stopCapture();
    } finally {
      try {
        await this.handle.dispose();
      } finally {
        this.mount.remove();
      }
    }
  }
}
