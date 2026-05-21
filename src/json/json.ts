import { reduce } from "..";

import {
  createGeneratorDriver,
  createStringGeneratorDriver,
} from "../util/generators";
import {
  createJSONParserFactory,
  parseJSONFromScanner,
  type ParseOutput,
} from "./parser";
import { createJSONScannerFactory, scanJSON, type ScanOutput } from "./scanner";

export type JSONParserOutput = ParseOutput;

export type JSONParserOptions = {
  /** Emit onPartialLiteralValue events for unterminated string literals at chunk boundaries. */
  emitPartialStrings?: boolean;
};

export type IncrementalJSONParser = {
  push: (chunk: string, emit: (event: JSONParserOutput) => void) => void;
  close: (emit: (event: JSONParserOutput) => void) => void;
};

export function createIncrementalJSONParser(
  options: JSONParserOptions = {},
): IncrementalJSONParser {
  const scanner = createStringGeneratorDriver(createJSONScannerFactory(options));
  const parser = createGeneratorDriver(createJSONParserFactory());
  let active = false;
  let closed = false;

  function assertCanDrain() {
    if (active) {
      throw new Error("Previous parser output must be consumed before pushing more input");
    }
  }

  function parseScannerOutput(token: ScanOutput, emit: (event: JSONParserOutput) => void) {
    parser.push(token, emit);
  }

  return {
    push(chunk, emit) {
      if (closed) {
        throw new Error("Parser is closed");
      }
      assertCanDrain();
      active = true;
      try {
        scanner.push(chunk, (token) => parseScannerOutput(token, emit));
      } finally {
        active = false;
      }
    },
    close(emit) {
      if (closed) {
        throw new Error("Parser is closed");
      }
      assertCanDrain();
      closed = true;
      active = true;
      try {
        scanner.close((token) => parseScannerOutput(token, emit));
        parser.close(emit);
      } finally {
        active = false;
      }
    },
  };
}

export function parseJSON(
  options: JSONParserOptions = {},
): TransformStream<string, JSONParserOutput> {
  const scanner = scanJSON(options);
  const parser = parseJSONFromScanner();

  let writer: WritableStreamDefaultWriter<string>;
  let reader: ReadableStreamDefaultReader<JSONParserOutput>;
  let pumpPromise: Promise<void>;

  return new TransformStream<string, JSONParserOutput>({
    start(controller) {
      const pipePromise = scanner.readable.pipeTo(parser.writable, {
        preventCancel: true,
      });

      writer = scanner.writable.getWriter();
      reader = parser.readable.getReader();
      pumpPromise = (async () => {
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) {
              break;
            }
            controller.enqueue(value);
          }
          await pipePromise;
        } catch (error) {
          controller.error(error);
          await writer.abort(error).catch(() => {});
        } finally {
          reader.releaseLock();
        }
      })();
    },
    async transform(chunk) {
      await writer.write(chunk);
    },
    async flush() {
      await writer.close();
      writer.releaseLock();
      await pumpPromise;
    },
  });
}

export function jsonToJSObject(): TransformStream<JSONParserOutput, any> {
  return reduce((acc, chunk) => {
    if (chunk.type === "onLiteralValue") {
      const { value, path } = chunk;
      if (path.length === 0) {
        // Top-level literal value
        return value;
      }

      // Set the value at the specified path
      let obj = acc;
      for (let i = 0; i < path.length - 1; i++) {
        const segment = path[i];
        if (obj[segment] === undefined) {
          obj[segment] = typeof path[i + 1] === "number" ? [] : {};
        }
        obj = obj[segment];
      }
      obj[path[path.length - 1]] = value;
    }

    if (chunk.type === "onObjectBegin") {
      const { path } = chunk;
      if (path.length === 0) {
        // Top-level object
        return acc === null ? {} : acc;
      }

      // Create nested object at specified path
      let obj = acc;
      for (let i = 0; i < path.length - 1; i++) {
        const segment = path[i];
        if (obj[segment] === undefined) {
          obj[segment] = typeof path[i + 1] === "number" ? [] : {};
        }
        obj = obj[segment];
      }
      obj[path[path.length - 1]] = {};
    }

    if (chunk.type === "onObjectEnd") {
      // Nothing special needed for object end
    }

    if (chunk.type === "onObjectProperty") {
      // Property names are already handled in onLiteralValue
    }

    if (chunk.type === "onArrayBegin") {
      const { path } = chunk;
      if (path.length === 0) {
        // Top-level array
        return acc === null ? [] : acc;
      }

      // Create nested array at specified path
      let obj = acc;
      for (let i = 0; i < path.length - 1; i++) {
        const segment = path[i];
        if (obj[segment] === undefined) {
          obj[segment] = typeof path[i + 1] === "number" ? [] : {};
        }
        obj = obj[segment];
      }
      obj[path[path.length - 1]] = [];
    }

    if (chunk.type === "onArrayEnd") {
      // Nothing special needed for array end
    }

    return acc;
  }, null as any);
}
