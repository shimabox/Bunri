import { readdir, readFile } from "node:fs/promises";
import { stableJson } from "../../src/protocol/stable-json";

export const GOLDEN_DIRECTORY = new URL("../../fixtures/stable-json-v1/", import.meta.url);
const PROTOCOL_DOCUMENTS = new URL("../../fixtures/protocol-v1/valid/", import.meta.url);

export interface StableJsonGolden {
  /** GOLDEN_DIRECTORY の中のファイル名。 */
  file: string;
  /** その golden にあるべきバイト列。 */
  expected: Uint8Array;
}

/** 全部の golden を、それぞれの入力から作る。書き出しとテストが同じ一覧を使う。 */
export async function stableJsonGoldens(): Promise<StableJsonGolden[]> {
  const inputs = (await readdir(GOLDEN_DIRECTORY)).filter((name) => name.endsWith(".input.json")).sort();
  const values: [name: string, value: unknown][] = [
    ["manifest-v1", await readJson(new URL("manifest-v1.json", PROTOCOL_DOCUMENTS))],
    ["library-v1", await readJson(new URL("library-v1.json", PROTOCOL_DOCUMENTS))],
    // JSON では書けない値。
    ["non-finite", { nan: NaN, negative: -Infinity, positive: Infinity }],
  ];
  for (const input of inputs) values.push([input.slice(0, -".input.json".length), await readJson(new URL(input, GOLDEN_DIRECTORY))]);
  return values.map(([name, value]) => ({ file: `${name}.stable.json`, expected: new TextEncoder().encode(stableJson(value)) }));
}

async function readJson(path: URL): Promise<unknown> {
  return JSON.parse(await readFile(path, "utf8"));
}
