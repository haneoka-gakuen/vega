import { beginFixedStageEncoding, type StageVideoOptions } from "./engine/StageEncoding";

export interface CanvasAnimationOptions {
  container: Exclude<NonNullable<StageVideoOptions["container"]>, "wav">;
  fps: number;
  durationSeconds: number;
  transparentBackground?: boolean;
  signal?: AbortSignal;
  onProgress?(completed: number, total: number): void;
}

/** Encode a silent canvas one frame at a time, waiting for the encoder before drawing again. */
export async function encodeCanvasAnimation(
  canvas: HTMLCanvasElement,
  options: CanvasAnimationOptions,
  render: (seconds: number, frame: number) => Promise<void> | void,
): Promise<Blob> {
  const { fps, durationSeconds, signal, onProgress } = options;
  if (!(fps > 0 && durationSeconds > 0 && Number.isFinite(fps * durationSeconds)))
    throw new RangeError("Invalid animation duration or frame rate");
  signal?.throwIfAborted();
  const total = Math.ceil(fps * durationSeconds);
  const encoder = await beginFixedStageEncoding(
    canvas,
    { ...options, width: canvas.width, height: canvas.height },
    undefined,
    false,
  );
  try {
    for (let frame = 0; frame < total; frame++) {
      signal?.throwIfAborted();
      const seconds = frame / fps;
      await render(seconds, frame);
      signal?.throwIfAborted();
      await encoder.add(seconds);
      onProgress?.(frame + 1, total);
      if (frame % 4 === 3) await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
    signal?.throwIfAborted();
    return await encoder.finish(total / fps);
  } catch (error) {
    await encoder.cancel?.().catch(() => undefined);
    throw error;
  }
}
