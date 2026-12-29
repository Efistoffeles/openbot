import { splitsSurrogatePair } from "../model-text-limit";

export const OPENBOT_TOOL_RESULT_MAX_CHARS = 120_000;
const OPENBOT_TOOL_RESULT_HEAD_CHARS = 88_000;
const OPENBOT_TOOL_RESULT_TAIL_CHARS = 32_000;

export interface OpenBotToolResponse {
  success: boolean;
  contentItems: Array<{ type: "inputText"; text: string }>;
}

function capOpenBotToolText(text: string): string {
  if (text.length <= OPENBOT_TOOL_RESULT_MAX_CHARS) return text;
  const headEnd = splitsSurrogatePair(text, OPENBOT_TOOL_RESULT_HEAD_CHARS)
    ? OPENBOT_TOOL_RESULT_HEAD_CHARS - 1
    : OPENBOT_TOOL_RESULT_HEAD_CHARS;
  const rawTailStart = text.length - OPENBOT_TOOL_RESULT_TAIL_CHARS;
  const tailStart = splitsSurrogatePair(text, rawTailStart) ? rawTailStart + 1 : rawTailStart;
  const omitted = tailStart - headEnd;
  return `${text.slice(0, headEnd)}\n...[truncated ${omitted} chars]...\n${text.slice(tailStart)}`;
}

export function openBotToolResult(value: unknown): OpenBotToolResponse {
  return {
    success: true,
    contentItems: [{ type: "inputText", text: capOpenBotToolText(JSON.stringify(value)) }],
  };
}

export function openBotToolFailure(
  message: string,
  details?: Readonly<Record<string, number | boolean>>,
): OpenBotToolResponse {
  return {
    success: false,
    contentItems: [{ type: "inputText", text: capOpenBotToolText(JSON.stringify({ ...details, error: message })) }],
  };
}
