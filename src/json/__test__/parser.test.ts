import { test, describe, expect } from "vitest";

import { arrayStream, collect, takeLast } from "../..";
import { createIncrementalJSONParser, jsonToJSObject, parseJSON } from "../json";
import type { JSONParserOutput } from "../json";

async function collectEvents(chunks: string[]) {
  return await collect(arrayStream(chunks).pipeThrough(parseJSON()));
}

async function collectPartialEvents(chunks: string[]) {
  return await collect(
    arrayStream(chunks).pipeThrough(parseJSON({ emitPartialStrings: true })),
  );
}

async function assertValidParse(input: string, expected: unknown) {
  await assertValidParseChunks([...input], expected);
}

async function assertValidParseChunks(chunks: string[], expected: unknown) {
  const events = await collectEvents(chunks);
  const errors = events.filter((e) => e.type === "onError");
  expect(errors).toHaveLength(0);
  const [value] = await collect(
    arrayStream(events)
      .pipeThrough(jsonToJSObject())
      .pipeThrough(takeLast(1)),
  );
  expect(value).toStrictEqual(expected);
}

async function assertInvalidParse(input: string, expectedPartial: unknown) {
  const events = await collectEvents([...input]);
  expect(events.some((e) => e.type === "onError")).toBe(true);
  const [partial] = await collect(
    arrayStream(events)
      .pipeThrough(jsonToJSObject())
      .pipeThrough(takeLast(1)),
  );
  expect(partial).toStrictEqual(expectedPartial);
}

describe("parse", () => {
  function pushJSON(parser: ReturnType<typeof createIncrementalJSONParser>, chunk: string) {
    const events: JSONParserOutput[] = [];
    parser.push(chunk, (event) => events.push(event));
    return events;
  }

  function closeJSON(parser: ReturnType<typeof createIncrementalJSONParser>) {
    const events: JSONParserOutput[] = [];
    parser.close((event) => events.push(event));
    return events;
  }

  test("incremental parser push returns events produced by each chunk", () => {
    const parser = createIncrementalJSONParser({ emitPartialStrings: true });

    expect(pushJSON(parser, '{"todos":[{"content":"wri')).toStrictEqual([
      { type: "onObjectBegin", path: [] },
      { type: "onObjectProperty", name: "todos", path: [] },
      { type: "onArrayBegin", path: ["todos"] },
      { type: "onObjectBegin", path: ["todos", 0] },
      { type: "onObjectProperty", name: "content", path: ["todos", 0] },
      {
        type: "onPartialLiteralValue",
        value: "wri",
        path: ["todos", 0, "content"],
      },
    ]);

    expect(pushJSON(parser, 'te test"}]}')).toStrictEqual([
      {
        type: "onLiteralValue",
        value: "write test",
        path: ["todos", 0, "content"],
      },
      { type: "onObjectEnd", path: ["todos", 0] },
      { type: "onArrayEnd", path: ["todos", 0] },
    ]);

    expect(closeJSON(parser)).toStrictEqual([
      { type: "onObjectEnd", path: [] },
    ]);
  });

  test("incremental parser prevents reentrant pushes", () => {
    const parser = createIncrementalJSONParser({ emitPartialStrings: true });
    expect(() => {
      parser.push('{"name":"str', () => {
        parser.push('eam"}', () => {});
      });
    }).toThrow(
      "Previous parser output must be consumed before pushing more input",
    );

    const parser2 = createIncrementalJSONParser({ emitPartialStrings: true });
    expect(pushJSON(parser2, '{"name":"str')).toStrictEqual([
      { type: "onObjectBegin", path: [] },
      { type: "onObjectProperty", name: "name", path: [] },
      { type: "onPartialLiteralValue", value: "str", path: ["name"] },
    ]);

    expect(pushJSON(parser2, 'eam"}')).toStrictEqual([
      { type: "onLiteralValue", value: "stream", path: ["name"] },
    ]);
    expect(closeJSON(parser2)).toStrictEqual([{ type: "onObjectEnd", path: [] }]);
  });

  test("partial string literals", async () => {
    expect(await collectPartialEvents(['{"name":"str', 'eam"}'])).toStrictEqual([
      { type: "onObjectBegin", path: [] },
      { type: "onObjectProperty", name: "name", path: [] },
      { type: "onPartialLiteralValue", value: "str", path: ["name"] },
      { type: "onLiteralValue", value: "stream", path: ["name"] },
      { type: "onObjectEnd", path: [] },
    ]);
  });

  test("literals", async () => {
    await assertValidParse("true", true);
    await assertValidParse("false", false);
    await assertValidParse("null", null);
    await assertValidParse('"foo"', "foo");
    await assertValidParse(
      '"\\"-\\\\-\\/-\\b-\\f-\\n-\\r-\\t"',
      '"-\\-/-\b-\f-\n-\r-\t',
    );
    await assertValidParse('"\\u00DC"', "Ü");
    await assertValidParse("9", 9);
    await assertValidParse("-9", -9);
    await assertValidParse("0.129", 0.129);
    await assertValidParse("23e3", 23e3);
    await assertValidParse("1.2E+3", 1.2e3);
    await assertValidParse("1.2E-3", 1.2e-3);
    await assertValidParse("1.2E-3 // comment", 1.2e-3);
  });

  test("objects", async () => {
    await assertValidParse("{}", {});
    await assertValidParse('{ "foo": true }', { foo: true });
    await assertValidParse('{ "bar": 8, "xoo": "foo" }', {
      bar: 8,
      xoo: "foo",
    });
    await assertValidParse('{ "hello": [], "world": {} }', {
      hello: [],
      world: {},
    });
    await assertValidParse('{ "a": false, "b": true, "c": [ 7.4 ] }', {
      a: false,
      b: true,
      c: [7.4],
    });
    await assertValidParse(
      '{ "lineComment": "//", "blockComment": ["/*", "*/"], "brackets": [ ["{", "}"], ["[", "]"], ["(", ")"] ] }',
      {
        lineComment: "//",
        blockComment: ["/*", "*/"],
        brackets: [
          ["{", "}"],
          ["[", "]"],
          ["(", ")"],
        ],
      },
    );
    await assertValidParse('{ "hello": [], "world": {} }', {
      hello: [],
      world: {},
    });
    await assertValidParse(
      '{ "hello": { "again": { "inside": 5 }, "world": 1 }}',
      {
        hello: { again: { inside: 5 }, world: 1 },
      },
    );
    await assertValidParse('{ "foo": /*hello*/true }', { foo: true });
    await assertValidParse('{ "": true }', { "": true });
  });

  test("arrays", async () => {
    await assertValidParse("[]", []);
    await assertValidParse("[ [],  [ [] ]]", [[], [[]]]);
    await assertValidParse("[ 1, 2, 3 ]", [1, 2, 3]);
    await assertValidParse('[ { "a": null } ]', [{ a: null }]);
  });

  test("objects with errors", async () => {
    await assertInvalidParse("{,}", {});
    await assertInvalidParse('{ "bar": 8 "xoo": "foo" }', {
      bar: 8,
      xoo: "foo",
    });
    await assertInvalidParse('{ ,"bar": 8 }', { bar: 8 });
    await assertInvalidParse('{ ,"bar": 8, "foo" }', { bar: 8 });
    await assertInvalidParse('{ "bar": 8, "foo": }', { bar: 8 });
    await assertInvalidParse('{ 8, "foo": 9 }', { foo: 9 });
  });

  test("array with errors", async () => {
    await assertInvalidParse("[,]", []);
    await assertInvalidParse("[ 1 2, 3 ]", [1, 2, 3]);
    await assertInvalidParse("[ ,1, 2, 3 ]", [1, 2, 3]);
    await assertInvalidParse("[ ,1, 2, 3, ]", [1, 2, 3]);
  });

  test("errors", async () => {
    await assertInvalidParse("1,1", 1);
  });

  test("trailing comma", async () => {
    await assertValidParse('{ "hello": [], }', { hello: [] });
    await assertValidParse('{ "hello": [] }', { hello: [] });
    await assertValidParse('{ "hello": [], "world": {}, }', {
      hello: [],
      world: {},
    });
    await assertValidParse('{ "hello": [], "world": {} }', {
      hello: [],
      world: {},
    });
    await assertValidParse("[ 1, 2, ]", [1, 2]);
    await assertValidParse("[ 1, 2 ]", [1, 2]);
  });

  test("multi-character chunks spanning token boundaries", async () => {
    await assertValidParseChunks(
      [
        '{ "a": [1',
        ', 2, {"b": "x',
        '\\u00DC"}], ',
        '"c": t',
        'rue /* done */ }',
      ],
      {
        a: [1, 2, { b: "xÜ" }],
        c: true,
      },
    );
  });

  test("long chunked arrays survive buffer compaction", async () => {
    const expected = Array.from({ length: 15_000 }, (_, i) => i);
    const input = JSON.stringify(expected);
    const chunks: string[] = [];
    for (let i = 0; i < input.length; i += 5) {
      chunks.push(input.slice(i, i + 5));
    }
    await assertValidParseChunks(chunks, expected);
  });
});
