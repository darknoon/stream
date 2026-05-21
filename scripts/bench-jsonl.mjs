#!/usr/bin/env node
/**
 * Prototype Claude-style JSONL transcript reducer.
 *
 * Usage:
 *   pnpm run bench:jsonl -- /path/to/transcript.jsonl
 *
 * The script prints aggregate counts and state shape only. It does not print
 * transcript message text, tool inputs, or tool results.
 */

import { createWriteStream, readFileSync, writeFileSync } from "node:fs";
import { performance } from "node:perf_hooks";

import { createIncrementalJSONParser } from "../dist/index.js";

function parseArgs(argv) {
  const args = argv.filter((arg) => arg !== "--");
  let filePath = process.env.JSONL_BENCH_FILE;
  let stateOutputPath = process.env.JSONL_STATE_OUT;
  let statesOutputPath = process.env.JSONL_STATES_OUT;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--write-state") {
      stateOutputPath = args[++i];
      continue;
    }
    if (arg === "--write-states") {
      statesOutputPath = args[++i];
      continue;
    }
    if (!filePath) {
      filePath = arg;
    }
  }

  return { filePath, stateOutputPath, statesOutputPath };
}

const { filePath, stateOutputPath, statesOutputPath } = parseArgs(
  process.argv.slice(2),
);

if (!filePath) {
  console.error(
    "Usage: pnpm run bench:jsonl -- /path/to/transcript.jsonl [--write-state /path/to/state.json] [--write-states /path/to/states.jsonl]",
  );
  process.exit(1);
}

async function writeJSONLine(writer, value) {
  if (!writer) return;
  if (!writer.write(`${JSON.stringify(value)}\n`)) {
    await new Promise((resolve, reject) => {
      writer.once("drain", resolve);
      writer.once("error", reject);
    });
  }
}

async function closeWriter(writer) {
  if (!writer) return;
  await new Promise((resolve, reject) => {
    writer.end(resolve);
    writer.once("error", reject);
  });
}

function updateAtIndex(array, index, value) {
  const next = array.slice();
  next[index] = value;
  return next;
}

function emptyContainerFor(nextSegment) {
  return typeof nextSegment === "number" ? [] : {};
}

function setJSONPathImmutable(root, path, value) {
  if (path.length === 0) return value;

  const [segment, ...rest] = path;
  const base =
    root != null && typeof root === "object"
      ? root
      : emptyContainerFor(segment);

  if (Array.isArray(base)) {
    const next = base.slice();
    next[segment] = setJSONPathImmutable(next[segment], rest, value);
    return next;
  }

  return {
    ...base,
    [segment]: setJSONPathImmutable(base[segment], rest, value),
  };
}

function applyJSONParserEvent(root, event) {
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

function createTranscriptReducer(metrics) {
  const toolInputParsers = new Map();

  function applyParserEvents(parserState, drive) {
    let input = parserState.input;
    drive((event) => {
      metrics.nestedParserEvents++;
      if (event.type === "onError") metrics.nestedParserErrors++;
      input = applyJSONParserEvent(input, event);
    });
    parserState.input =
      input && typeof input === "object" && !Array.isArray(input) ? input : {};
    return parserState.input;
  }

  return async function reduceTranscriptState(state, record) {
    if (record.type === "assistant" || record.type === "user") {
      return {
        history: [...state.history, record.message],
        active: state.active,
      };
    }

    if (record.type !== "stream_event" || !record.event) {
      return state;
    }

    const event = record.event;

    if (event.type === "message_start") {
      toolInputParsers.clear();
      return {
        history: state.history,
        active: { ...event.message, content: event.message.content.slice() },
      };
    }

    if (event.type === "message_stop") {
      toolInputParsers.clear();
      return state;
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
            { ...event.content_block },
          ),
        },
      };
    }

    if (event.type === "content_block_stop") {
      const block = state.active.content[event.index];
      const parserState = toolInputParsers.get(event.index);
      toolInputParsers.delete(event.index);
      if (block?.type !== "tool_use" || !parserState) {
        return state;
      }

      const nextInput = applyParserEvents(parserState, (emit) =>
        parserState.parser.close(emit),
      );
      if (nextInput === block.input) {
        return state;
      }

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

    let nextBlock = block;
    const delta = event.delta;

    if (delta.type === "thinking_delta" && block.type === "thinking") {
      nextBlock = { ...block, thinking: block.thinking + delta.thinking };
    } else if (delta.type === "signature_delta" && block.type === "thinking") {
      nextBlock = { ...block, signature: delta.signature };
    } else if (delta.type === "text_delta" && block.type === "text") {
      nextBlock = { ...block, text: block.text + delta.text };
    } else if (delta.type === "input_json_delta" && block.type === "tool_use") {
      metrics.toolInputChars += delta.partial_json.length;
      const parserState =
        toolInputParsers.get(event.index) ?? {
          parser: createIncrementalJSONParser({ emitPartialStrings: true }),
          input: {},
        };
      toolInputParsers.set(event.index, parserState);
      const input = applyParserEvents(parserState, (emit) =>
        parserState.parser.push(delta.partial_json, emit),
      );
      nextBlock = {
        ...block,
        input,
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

function increment(map, key) {
  map.set(key, (map.get(key) ?? 0) + 1);
}

function summarizeActive(active) {
  if (!active) return null;
  return {
    role: active.role,
    contentBlocks: active.content.length,
    blockTypes: active.content.map((block) => block?.type ?? null),
  };
}

const text = readFileSync(filePath, "utf8");
const lines = text.split(/\r?\n/).filter((line) => line.length > 0);

const counts = new Map();
const eventCounts = new Map();
const deltaCounts = new Map();
const blockStartCounts = new Map();
const metrics = {
  nestedParserEvents: 0,
  nestedParserErrors: 0,
  toolInputChars: 0,
};

let state = { history: [], active: null };
let changedStates = 0;
let maxHistory = 0;
let maxActiveBlocks = 0;
let invalidLines = 0;
let statesWritten = 0;

const reduceTranscriptState = createTranscriptReducer(metrics);
const statesWriter = statesOutputPath ? createWriteStream(statesOutputPath) : null;
const start = performance.now();

for (const line of lines) {
  let record;
  try {
    record = JSON.parse(line);
  } catch {
    invalidLines++;
    continue;
  }

  increment(counts, record.type ?? "(missing)");
  if (record.event?.type) increment(eventCounts, record.event.type);
  if (record.event?.delta?.type) increment(deltaCounts, record.event.delta.type);
  if (record.event?.content_block?.type) {
    increment(blockStartCounts, record.event.content_block.type);
  }

  const previous = state;
  state = await reduceTranscriptState(state, record);
  if (state !== previous) changedStates++;
  maxHistory = Math.max(maxHistory, state.history.length);
  maxActiveBlocks = Math.max(maxActiveBlocks, state.active?.content.length ?? 0);
  await writeJSONLine(statesWriter, state);
  if (statesWriter) statesWritten++;
}

await closeWriter(statesWriter);

const elapsed = performance.now() - start;
if (stateOutputPath) {
  writeFileSync(stateOutputPath, `${JSON.stringify(state, null, 2)}\n`);
}

console.log(
  JSON.stringify(
    {
      lines: lines.length,
      invalidLines,
      elapsedMs: Math.round(elapsed),
      changedStates,
      topLevel: Object.fromEntries(counts),
      events: Object.fromEntries(eventCounts),
      deltas: Object.fromEntries(deltaCounts),
      blockStarts: Object.fromEntries(blockStartCounts),
      nestedParserEvents: metrics.nestedParserEvents,
      nestedParserErrors: metrics.nestedParserErrors,
      toolInputChars: metrics.toolInputChars,
      maxHistory,
      maxActiveBlocks,
      finalHistory: state.history.length,
      finalActive: summarizeActive(state.active),
      stateOutputPath: stateOutputPath ?? null,
      statesOutputPath: statesOutputPath ?? null,
      statesWritten,
    },
    null,
    2,
  ),
);
