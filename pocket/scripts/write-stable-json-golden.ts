import { writeFile } from "node:fs/promises";
import { GOLDEN_DIRECTORY, stableJsonGoldens } from "./lib/stable-json-golden";

// fixtures/stable-json-v1/ の golden を、今の stableJson() で書き直す。入力の一覧は README.md を参照。
for (const { file, expected } of await stableJsonGoldens()) {
  await writeFile(new URL(file, GOLDEN_DIRECTORY), expected);
  console.log(file);
}
