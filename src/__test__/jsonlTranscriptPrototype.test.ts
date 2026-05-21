import { describe, expect, test } from "vitest";

import { createIncrementalJSONParser } from "..";
import type { JSONParserOutput } from "../json/json";
import type { JSONPath } from "../json/parser";

type ContentBlock =
  | { type: "thinking"; thinking: string; signature?: string }
  | { type: "text"; text: string }
  | {
      type: "tool_use";
      id: string;
      name: string;
      input: Record<string, unknown>;
      caller?: unknown;
    }
  | { type: "tool_result"; tool_use_id: string; content: unknown };

type Message = {
  role: "assistant" | "user";
  content: ContentBlock[];
  [key: string]: unknown;
};

type PartialMessage = Partial<Omit<Message, "content">> & {
  role?: "assistant" | "user";
  content: ContentBlock[];
};

type TranscriptState = {
  history: Message[];
  active: PartialMessage | null;
};

type TranscriptRecord =
  | {
      type: "stream_event";
      event:
        | { type: "message_start"; message: PartialMessage }
        | {
            type: "content_block_start";
            index: number;
            content_block: ContentBlock;
          }
        | {
            type: "content_block_delta";
            index: number;
            delta:
              | { type: "thinking_delta"; thinking: string }
              | { type: "signature_delta"; signature: string }
              | { type: "text_delta"; text: string }
              | { type: "input_json_delta"; partial_json: string };
          }
        | { type: "message_delta"; delta?: Record<string, unknown>; usage?: unknown }
        | { type: "content_block_stop"; index: number }
        | { type: "message_stop" };
    }
  | { type: "assistant"; message: Message }
  | { type: "user"; message: Message };

type TranscriptReducer = (
  state: TranscriptState,
  record: TranscriptRecord,
) => Promise<TranscriptState>;

function updateAtIndex<T>(
  array: readonly T[],
  index: number,
  value: T,
): T[] {
  if (array[index] === value) return array.slice();
  const next = array.slice();
  next[index] = value;
  return next;
}

function emptyContainerFor(nextSegment: JSONPath[number] | undefined): unknown {
  return typeof nextSegment === "number" ? [] : {};
}

function setJSONPathImmutable(
  root: unknown,
  path: JSONPath,
  value: unknown,
): unknown {
  if (path.length === 0) return value;

  const [segment, ...rest] = path;
  const base =
    root != null && typeof root === "object"
      ? root
      : emptyContainerFor(segment);

  if (Array.isArray(base)) {
    const next = base.slice();
    next[segment as number] = setJSONPathImmutable(
      next[segment as number],
      rest,
      value,
    );
    return next;
  }

  const objectBase = base as Record<string, unknown>;
  return {
    ...objectBase,
    [segment]: setJSONPathImmutable(
      objectBase[segment],
      rest,
      value,
    ),
  };
}

function applyJSONParserEvent(root: unknown, event: JSONParserOutput): unknown {
  switch (event.type) {
    case "onObjectBegin":
      return setJSONPathImmutable(root, event.path, {});
    case "onArrayBegin":
      return setJSONPathImmutable(root, event.path, []);
    case "onLiteralValue":
    case "onPartialLiteralValue":
      return setJSONPathImmutable(root, event.path, event.value);
    default:
      return root;
  }
}

function createTranscriptReducer(): TranscriptReducer {
  const toolInputParsers = new Map<
    number,
    {
      parser: ReturnType<typeof createIncrementalJSONParser>;
      input: Record<string, unknown>;
    }
  >();

  return async function reduceTranscriptState(state, record) {
    if (record.type === "assistant" || record.type === "user") {
      return {
        history: [...state.history, record.message],
        active: state.active,
      };
    }

    const event = record.event;

    if (event.type === "message_start") {
      toolInputParsers.clear();
      return {
        history: state.history,
        active: { ...event.message, content: event.message.content.slice() },
      };
    }

    if (state.active == null) return state;

    if (event.type === "content_block_start") {
      if (event.content_block.type === "tool_use") {
        toolInputParsers.set(event.index, {
          parser: createIncrementalJSONParser({ emitPartialStrings: true }),
          input: {},
        });
      }
      return {
        history: state.history,
        active: {
          ...state.active,
          content: updateAtIndex(
            state.active.content,
            event.index,
            { ...event.content_block } as ContentBlock,
          ),
        },
      };
    }

    if (event.type === "message_stop") {
      toolInputParsers.clear();
      return state;
    }

    if (event.type === "content_block_stop") {
      const block = state.active.content[event.index];
      const parserState = toolInputParsers.get(event.index);
      toolInputParsers.delete(event.index);
      if (block?.type !== "tool_use" || parserState == null) {
        return state;
      }

      let input: unknown = parserState.input;
      parserState.parser.close((parserEvent) => {
        input = applyJSONParserEvent(input, parserEvent);
      });
      const nextInput =
        input && typeof input === "object" && !Array.isArray(input)
          ? (input as Record<string, unknown>)
          : {};
      if (nextInput === block.input) return state;

      return {
        history: state.history,
        active: {
          ...state.active,
          content: updateAtIndex(state.active.content, event.index, {
            ...block,
            input: nextInput,
          }),
        },
      };
    }

    if (event.type !== "content_block_delta") {
      return state;
    }

    const block = state.active.content[event.index];
    if (block == null) return state;

    let nextBlock: ContentBlock = block;
    const delta = event.delta;

    if (delta.type === "thinking_delta" && block.type === "thinking") {
      nextBlock = { ...block, thinking: block.thinking + delta.thinking };
    } else if (delta.type === "signature_delta" && block.type === "thinking") {
      nextBlock = { ...block, signature: delta.signature };
    } else if (delta.type === "text_delta" && block.type === "text") {
      nextBlock = { ...block, text: block.text + delta.text };
    } else if (delta.type === "input_json_delta" && block.type === "tool_use") {
      const parserState =
        toolInputParsers.get(event.index) ?? {
          parser: createIncrementalJSONParser({ emitPartialStrings: true }),
          input: {},
        };
      toolInputParsers.set(event.index, parserState);
      let input: unknown = parserState.input;
      parserState.parser.push(delta.partial_json, (parserEvent) => {
        input = applyJSONParserEvent(input, parserEvent);
      });
      parserState.input =
        input && typeof input === "object" && !Array.isArray(input)
          ? (input as Record<string, unknown>)
          : {};
      nextBlock = {
        ...block,
        input: parserState.input,
      };
    }

    if (nextBlock === block) return state;

    return {
      history: state.history,
      active: {
        ...state.active,
        content: updateAtIndex(state.active.content, event.index, nextBlock),
      },
    };
  };
}

describe("jsonl transcript prototype", () => {
  test("assembles active assistant state without mutating previous snapshots", async () => {
    const records: TranscriptRecord[] = [
      {
        type: "stream_event",
        event: {
          type: "message_start",
          message: { role: "assistant", content: [] },
        },
      },
      {
        type: "stream_event",
        event: {
          type: "content_block_start",
          index: 0,
          content_block: { type: "thinking", thinking: "" },
        },
      },
      {
        type: "stream_event",
        event: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "thinking_delta", thinking: "Need " },
        },
      },
      {
        type: "stream_event",
        event: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "thinking_delta", thinking: "a tool." },
        },
      },
      {
        type: "stream_event",
        event: {
          type: "content_block_start",
          index: 1,
          content_block: {
            type: "tool_use",
            id: "toolu_sanitized",
            name: "TodoWrite",
            input: {},
            caller: { type: "direct" },
          },
        },
      },
      {
        type: "stream_event",
        event: {
          type: "content_block_delta",
          index: 1,
          delta: { type: "input_json_delta", partial_json: "{\"todos\":[{\"content\":\"wri" },
        },
      },
      {
        type: "stream_event",
        event: {
          type: "content_block_delta",
          index: 1,
          delta: { type: "input_json_delta", partial_json: "te test\",\"status\":\"in_progress\"}]}" },
        },
      },
      {
        type: "user",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_sanitized",
              content: "ok",
            },
          ],
        },
      },
    ];

    const snapshots: TranscriptState[] = [];
    const reduceTranscriptState = createTranscriptReducer();
    let state: TranscriptState = { history: [], active: null };
    for (const record of records) {
      state = await reduceTranscriptState(state, record);
      snapshots.push(state);
    }

    expect(snapshots[0].active).toMatchObject({
      role: "assistant",
      content: [],
    });
    expect(snapshots[1].active?.content[0]).toEqual({
      type: "thinking",
      thinking: "",
    });
    expect(snapshots[2].active?.content[0]).toEqual({
      type: "thinking",
      thinking: "Need ",
    });
    expect(snapshots[3].active?.content[0]).toEqual({
      type: "thinking",
      thinking: "Need a tool.",
    });
    expect(snapshots[2].active?.content[0]).toEqual({
      type: "thinking",
      thinking: "Need ",
    });
    expect(snapshots[5].active?.content[1]).toMatchObject({
      type: "tool_use",
      input: { todos: [{ content: "wri" }] },
    });
    expect(snapshots[6].active?.content[1]).toMatchObject({
      type: "tool_use",
      input: { todos: [{ content: "write test", status: "in_progress" }] },
    });
    expect(snapshots[7].history).toHaveLength(1);
    expect(snapshots[7].history[0].content[0]).toEqual({
      type: "tool_result",
      tool_use_id: "toolu_sanitized",
      content: "ok",
    });

    expect(snapshots[4].history).toBe(snapshots[5].history);
    expect(snapshots[5].active?.content[0]).toBe(snapshots[6].active?.content[0]);
    expect(snapshots[5].active?.content[1]).not.toBe(
      snapshots[6].active?.content[1],
    );
  });

  test("does not reuse nested tool input buffers across assistant messages", async () => {
    const records: TranscriptRecord[] = [
      {
        type: "stream_event",
        event: {
          type: "message_start",
          message: { role: "assistant", content: [] },
        },
      },
      {
        type: "stream_event",
        event: {
          type: "content_block_start",
          index: 0,
          content_block: {
            type: "tool_use",
            id: "toolu_first",
            name: "FirstTool",
            input: {},
          },
        },
      },
      {
        type: "stream_event",
        event: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "input_json_delta", partial_json: "{\"first\":true}" },
        },
      },
      {
        type: "stream_event",
        event: { type: "message_stop" },
      },
      {
        type: "stream_event",
        event: {
          type: "message_start",
          message: { role: "assistant", content: [] },
        },
      },
      {
        type: "stream_event",
        event: {
          type: "content_block_start",
          index: 0,
          content_block: {
            type: "tool_use",
            id: "toolu_second",
            name: "SecondTool",
            input: {},
          },
        },
      },
      {
        type: "stream_event",
        event: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "input_json_delta", partial_json: "{\"second\":true}" },
        },
      },
    ];

    const reduceTranscriptState = createTranscriptReducer();
    let state: TranscriptState = { history: [], active: null };
    for (const record of records) {
      state = await reduceTranscriptState(state, record);
    }

    expect(state.active?.content[0]).toMatchObject({
      type: "tool_use",
      id: "toolu_second",
      input: { second: true },
    });
    expect(state.active?.content[0]).not.toMatchObject({
      input: { first: true },
    });
  });
});
