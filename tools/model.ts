// Switch lynbot's model on demand. The running bot picks it up on the very next message (no restart).
//   node tools/model.ts                     show the current model
//   node tools/model.ts hydrogen [24h]      pin to Gemini 4 Hydrogen (Medium) on Antigravity (default 24h)
//   node tools/model.ts opus 6h             pin to Claude Opus 5.5 for 6 hours
//   node tools/model.ts claude              back to the default (Claude Sonnet 5.5)
// Names: claude/default/sonnet, opus, haiku, hydrogen, hydrogen high, neon, neon high, carbon, carbon high, or provider/model.
import { DEFAULT_PIN_MS, DEFAULT_TARGET, clearPin, formatRemaining, parseDuration, providerLabel, readPin, resolveModel, writePin } from "../model-pin.ts";

const args = process.argv.slice(2).filter((a) => a !== "set");
const show = () => {
  const pin = readPin();
  console.log(
    pin
      ? `Pinned: ${pin.label} on ${providerLabel(pin.provider)} (${pin.provider}/${pin.model}), ${formatRemaining(pin.until - Date.now())} left.`
      : `Default: ${DEFAULT_TARGET.label} (nothing pinned).`,
  );
};

if (!args.length || /^(?:status|show)$/i.test(args[0])) {
  show();
} else if (/^(?:clear|off|reset|unpin)$/i.test(args[0])) {
  clearPin();
  console.log(`Back to the default: ${DEFAULT_TARGET.label}. Takes effect on the next message.`);
} else {
  let durationMs = DEFAULT_PIN_MS;
  const last = args.at(-1)!;
  const dur = args.length > 1 ? parseDuration(last) : null;
  const name = (dur !== null ? args.slice(0, -1) : args).join(" ").replace(/\s+for$/i, "");
  if (dur !== null) durationMs = dur;
  const target = resolveModel(name);
  if (target === undefined) {
    console.error(`Unknown model "${name}". Try: claude, opus, haiku, hydrogen, hydrogen high, neon, carbon, or provider/model.`);
    process.exit(1);
  }
  if (target === null) {
    clearPin();
    console.log(`Back to the default: ${DEFAULT_TARGET.label}. Takes effect on the next message.`);
  } else {
    const pin = writePin(target, durationMs);
    console.log(
      `Pinned to ${pin.label} on ${providerLabel(pin.provider)} for ${formatRemaining(pin.until - pin.setAt)}. Takes effect on the next message; no restart needed. Revert: node tools/model.ts claude (or "!model claude" in Discord).`,
    );
  }
}
