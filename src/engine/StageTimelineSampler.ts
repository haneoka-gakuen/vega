import { StageFrameClock } from "../core/StageFrameClock";
import { frameDelta } from "./frameDelta";
import type { AdvStory } from "../types/AdvRuntime";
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
  get auditioning(): boolean { return this.trial !== undefined; }
  private trial?: {
    target: string;
    model: Awaited<ReturnType<NonNullable<StorySceneBackend["createActorAudition"]>>>;
    name?: string;
    kind?: string;
    elapsed: number;
  };
  private range?: {
    start: number;
    end: number;
    frames: { seconds: number; image: HTMLCanvasElement }[];
  };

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

  async updateFrame(previous: AdvStory, next: AdvStory, index: number, signal: AbortSignal) {
    const delta = frameDelta(previous, next, index, this.position);
    if (!delta || this.disposed || !this.surface) return;
    const { player } = this.handle;
    const scene = player.SceneRoot;
    if (delta.transforms.size && (!scene.writeScreenTransform ||
      [...delta.transforms.keys()].some(target => !scene.isCharacterShowing(target)))) return;
    if (delta.performances.some(command => !scene.isCharacterShowing(command.targetName!) || command.timelineSourceWindow)) return;
    const talk = player.state.talk;
    if (delta.speech && (!talk.visible || !talk.sourceCommand ||
      talk.sourceCommand.commandId !== delta.speech.commandId || talk.textFormat && talk.textFormat !== "plain")) return;
    await this.clearAudition();
    this.clearRange();
    signal.throwIfAborted();
    for (const [target, values] of delta.transforms) {
      const previous = scene.readScreenTransform?.(target);
      scene.writeScreenTransform!(target, {
        current: { ...previous?.current, ...values },
        planned: { ...previous?.planned, ...values },
      });
    }
    for (const cmd of delta.performances) {
      if (cmd.motionName) scene.playMotionForTarget(cmd.targetName!, cmd.motionName, Number(cmd.motionFadeIn ?? 0));
      if (cmd.expressionName) scene.playExpressionForTarget(cmd.targetName!, cmd.expressionName, Number(cmd.motionFadeIn ?? 0));
    }
    if (delta.speech) {
      const { text, speaker } = player.resolveDialogue(delta.speech);
      const count = Array.from(talk.displayedText).length;
      talk.sourceCommand = delta.speech;
      talk.speaker = speaker.text;
      talk.speakerLang = speaker.lang;
      talk.text = text.text;
      talk.textLang = text.lang;
      talk.displayedText = talk.textComplete ? text.text : Array.from(text.text).slice(0, count).join("");
    }
    return { frame: await this.captureAt(this.position, signal), validUntil: delta.validUntil };
  }

  previewActors() {
    return this.handle.player.SceneRoot.previewActors?.() ?? [];
  }

  async audition({ target, name, kind, elapsed }: {
    target: string; name: string; kind: "Motion" | "Expression"; elapsed: number;
  }, signal: AbortSignal) {
    const scene = this.handle.player.SceneRoot;
    if (!scene.createActorAudition) throw new Error("Character preview is unavailable");
    if (this.trial?.target !== target) {
      await this.clearAudition();
      this.trial = { target, model: await scene.createActorAudition(target, signal), elapsed: 0 };
    }
    const trial = this.trial;
    if (name !== trial.name || kind !== trial.kind || elapsed < trial.elapsed) {
      await trial.model.prepare(kind, name);
      trial.name = name;
      trial.kind = kind;
      trial.elapsed = 0;
    }
    signal.throwIfAborted();
    const delta = Math.min(0.2, Math.max(0, elapsed - trial.elapsed));
    trial.elapsed = elapsed;
    return trial.model.render(delta, () => this.captureAt(this.position, signal));
  }

  private async clearAudition() {
    const trial = this.trial;
    this.trial = undefined;
    await trial?.model.dispose();
  }

  async previewTransform(target: string, value: import("@haneoka/vega-protocol").VegaPreviewTransform, signal: AbortSignal) {
    const scene = this.handle.player.SceneRoot;
    if (!scene.writeScreenTransform || !scene.clearScreenTransform || !scene.isCharacterShowing(target))
      throw new Error("Character is not on stage");
    const before = scene.readScreenTransform?.(target);
    const current = {
      ...before?.current,
      ...(value.position && { x: value.position.x, y: value.position.y }),
      ...(value.scale && { scaleX: value.scale.x, scaleY: value.scale.y }),
      ...(value.rotationDegrees !== undefined && { rotation: value.rotationDegrees * Math.PI / 180 }),
    };
    try {
      scene.writeScreenTransform(target, { current, planned: current });
      return await this.captureAt(this.position, signal);
    } finally {
      if (before) scene.writeScreenTransform(target, before);
      else scene.clearScreenTransform(target);
    }
  }

  monitorAudio(enabled: boolean, seconds?: number): void {
    this.audio?.monitor(enabled, seconds);
  }

  clearRange(): void {
    if (!this.range) return;
    for (const frame of this.range.frames) frame.image.width = 0;
    this.range = undefined;
    this.audio?.retainMonitorRange();
  }

  /** Replay only frames rendered by this sampler, with the same timeline and branch decisions. */
  async previewAt(
    commandIndex: number,
    seconds: number,
    signal: AbortSignal,
    includeDialogue: boolean,
    range?: { start: number; end: number },
  ): Promise<HTMLCanvasElement> {
    if (this.trial) await this.clearAudition();
    if (this.range && (range?.start !== this.range.start || range.end !== this.range.end || !this.audio?.canReplay))
      this.clearRange();
    const frames = this.range?.frames;
    if (frames?.length && seconds >= frames[0]!.seconds && seconds < this.position) {
      for (let i = frames.length - 1; i >= 0; i--) {
        if (frames[i]!.seconds <= seconds) return frames[i]!.image;
      }
    }
    if (this.position > seconds) await this.rewind(commandIndex, signal);
    if (!this.range && range && range.end - range.start <= 12 && seconds === range.start) {
      this.range = { ...range, frames: [] };
      this.audio?.retainMonitorRange(seconds);
    }
    const image = await this.captureAt(seconds, signal, includeDialogue);
    if (this.range) {
      const { start, end, frames } = this.range;
      const count = Math.ceil((end - start) * 24);
      const last = frames.at(-1);
      if (seconds < end && frames.length < count &&
          (!last || Math.floor((last.seconds - start) * 24) < Math.floor((seconds - start) * 24))) {
        const scale = Math.min(1, Math.sqrt((32 * 1024 ** 2) / (4 * count * image.width * image.height)));
        const copy = this.mount.ownerDocument.createElement("canvas");
        copy.width = Math.max(1, Math.floor(image.width * scale));
        copy.height = Math.max(1, Math.floor(image.height * scale));
        const ctx = copy.getContext("2d");
        if (ctx) {
          ctx.drawImage(image, 0, 0, copy.width, copy.height);
          frames.push({ seconds, image: copy });
        } else this.clearRange();
      }
    }
    return image;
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
      const next = seconds - this.position <= 1 / 60 + 1e-9 ? seconds : this.position + 1 / 60;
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
    await this.clearAudition();
    this.clearRange();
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
