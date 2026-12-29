import assert from "node:assert/strict";
import { test } from "node:test";
import { vi } from "../app/text/vi.ts";
import { credentialsFrom } from "../app/auth/credentials.ts";

const glm = { GLM_BASE_URL: "https://glm.test/v4", GLM_MODEL: "g", GLM_API_KEY: "a" };
const deepseek = { DEEPSEEK_BASE_URL: "https://deepseek.test", DEEPSEEK_MODEL: "d", DEEPSEEK_API_KEY: "z" };

test("reads numbered keys in order, with the chosen provider first", () => {
  const env = { ...deepseek, ...glm, GLM_API_KEY_10: "c", GLM_API_KEY_2: " b ", GLM_API_KEY_3: "", GLM_API_KEY_OLD: "x", GLM_DAILY_TOKENS: "500" };
  const found = credentialsFrom(env, "glm", vi.settings);
  assert.deepEqual(found.map(({ name, apiKey, dailyTokens }) => [name, apiKey, dailyTokens]),
    [["glm#1", "a", 500], ["glm#2", "b", 500], ["glm#10", "c", 500], ["deepseek#1", "z", null]]);
});

test("a provider without a key is left out", () => {
  assert.deepEqual(credentialsFrom(glm, "deepseek", vi.settings).map(({ name }) => name), ["glm#1"]);
});

test("explains missing or wrong settings without showing a key", () => {
  assert.throws(() => credentialsFrom({}, "glm", vi.settings), /chưa có API key nào/);
  assert.throws(() => credentialsFrom(glm, "other", vi.settings), /không có nhà cung cấp tên other/);
  assert.throws(() => credentialsFrom({ ...glm, GLM_MODEL: "" }, "glm", vi.settings), /thiếu GLM_MODEL/);
  for (const limit of ["0", "-5", "abc", "1.5"]) {
    assert.throws(() => credentialsFrom({ ...glm, GLM_DAILY_TOKENS: limit }, "glm", vi.settings), /GLM_DAILY_TOKENS phải là số nguyên dương/);
  }
});
