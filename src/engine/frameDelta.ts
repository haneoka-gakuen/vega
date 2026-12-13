import { VEGA_ADV_OPCODE, VEGA_CORE_PROPERTY_CLIP, parsePropertyAnimationClip } from "@haneoka/vega-protocol";
import type { AdvCommand, AdvCommandGroupAction, AdvStory } from "../types/AdvRuntime";
import { samplePropertyAnimation } from "../rendering/PropertyAnimation";

export interface FrameDelta {
  transforms: Map<string, Record<string, number>>;
  speech?: AdvCommand;
  performances: AdvCommand[];
  validUntil: number;
}

const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);
const epsilon = 1e-6;

function placement(action: AdvCommandGroupAction) {
  const cmd = action.command;
  if (cmd.command !== VEGA_CORE_PROPERTY_CLIP || !cmd.stagePlacement || action.suppressed ||
      cmd.reset || !cmd.target || action.anchor || cmd.keep === false) return;
  const clip = parsePropertyAnimationClip(cmd.clip);
  if (clip.durationSeconds || clip.tracks.some(track => !["x","y","scaleX","scaleY","rotation"].includes(track.channel))) return;
  return { target: String(cmd.target), values: samplePropertyAnimation(clip, 0) };
}

function speechFields(command: AdvCommand) {
  const { text, textSegments, advanceAfterSeconds, ...fields } = command;
  return fields;
}

/** A projection can continue on its existing clock up to the first changed dispatch.
 * At a paused cut only absolute, idempotent visual edits may replace rendered state. */
export function frameDelta(previous: AdvStory, next: AdvStory, index: number, time: number): FrameDelta | undefined {
  const { commands: a, ...left } = previous;
  const { commands: b, ...right } = next;
  const first = a?.[index]?.commandGroup, second = b?.[index]?.commandGroup;
  if (!first || !second || !same(left, right) || !same(a!.slice(0, index), b!.slice(0, index))) return;
  const delta: FrameDelta = { transforms: new Map(), performances: [], validUntil:
    first.durationSeconds === second.durationSeconds ? Infinity : Math.min(first.durationSeconds, second.durationSeconds) };
  const oldActions: AdvCommandGroupAction[] = [];
  const newActions: AdvCommandGroupAction[] = [];
  for (const [group, actions] of [[first, oldActions], [second, newActions]] as const) {
    for (const action of group.actions) {
      if (action.anchor) return;
      if (action.atSeconds <= time + epsilon) actions.push(action);
    }
  }
  const oldFuture = first.actions.filter(action => action.atSeconds > time + epsilon);
  const newFuture = second.actions.filter(action => action.atSeconds > time + epsilon);
  for (let i = 0; i < Math.max(oldFuture.length, newFuture.length); i++) {
    if (!same(oldFuture[i], newFuture[i]))
      delta.validUntil = Math.min(delta.validUntil, oldFuture[i]?.atSeconds ?? Infinity, newFuture[i]?.atSeconds ?? Infinity);
  }
  const oldPlacements = new Map<string, Record<string, number>>();
  const oldRest = oldActions.filter(action => {
    const pose = Math.abs(action.atSeconds - time) < epsilon && placement(action);
    if (!pose) return true;
    oldPlacements.set(pose.target, { ...oldPlacements.get(pose.target), ...pose.values });
    return false;
  });
  const newRest = newActions.filter(action => {
    const pose = Math.abs(action.atSeconds - time) < epsilon && placement(action);
    if (!pose) return true;
    delta.transforms.set(pose.target, { ...delta.transforms.get(pose.target), ...pose.values });
    return false;
  });
  for (const [target, old] of oldPlacements) {
    const current = delta.transforms.get(target);
    if (!current || Object.keys(old).some(key => !(key in current))) return;
    if (same(current, old)) delta.transforms.delete(target);
  }
  let prior = 0;
  for (const after of newRest) {
    const before = oldRest[prior];
    if (same(before, after)) { prior++; continue; }
    const cmd = after.command;
    if (after.suppressed || cmd.condition || cmd.ignoreData) return;
    if (cmd.command === VEGA_ADV_OPCODE.Talk && before?.command.command === cmd.command &&
        !before.suppressed && before.atSeconds === after.atSeconds && !delta.speech &&
        same(speechFields(before.command), speechFields(cmd)) &&
        after === newRest.filter(action => action.command.command === VEGA_ADV_OPCODE.Talk).at(-1)) {
      delta.speech = cmd;
      prior++;
      continue;
    }
    if (Math.abs(after.atSeconds - time) > epsilon || !cmd.targetName || cmd.motionWait || cmd.delaySeconds ||
        (cmd.command !== VEGA_ADV_OPCODE.Motion && cmd.command !== VEGA_ADV_OPCODE.Expression)) return;
    if (before && before.atSeconds === after.atSeconds && before.command.command === cmd.command &&
        before.command.targetName === cmd.targetName) {
      if ((before.command.motionName && !cmd.motionName) || (before.command.expressionName && !cmd.expressionName)) return;
      prior++;
    }
    delta.performances.push(cmd);
  }
  if (prior !== oldRest.length) return;
  if (delta.transforms.size || delta.speech || delta.performances.length) delta.validUntil = time + epsilon;
  return delta;
}
