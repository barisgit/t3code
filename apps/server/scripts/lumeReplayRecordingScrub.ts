// T3's runtime instructions are the trailing part of every message it sends. lume echoes them,
// joined to the message text (cut in previews) or escaped inside its compaction request, where the
// message closes with `</message>`.
const RUNTIME_INSTRUCTIONS = /(?:<|&lt;)runtime_info(?:>|&gt;)[\s\S]*?(?=\n<\/message>|$)/gu;

/** Replaces T3's runtime instructions wherever lume echoes them, so fixtures carry none of them. */
export function scrubLumeRuntimeInstructions(text: string): string {
  return text.replace(RUNTIME_INSTRUCTIONS, "<runtime_info></runtime_info>");
}
