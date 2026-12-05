import { expect, test } from "bun:test";
import { countTokens } from "gpt-tokenizer/encoding/o200k_base";
import { RecallQuery } from "@/memory/recall-query";

// Our product must query Hindsight only from addressed messages when a batch contains them,
// because ambient CONTEXT MESSAGEs from other members pull unrelated facts into large group chats.
test("test_recall_query_focuses_on_addressed_messages_with_handles_when_mixed_with_context", () => {
  expect(
    RecallQuery.build({
      inputs: [
        {
          addressed: false,
          repliedText: null,
          senderFirstName: "Alice",
          senderUsername: "alice",
          text: "Unrelated chatter",
        },
        {
          addressed: true,
          repliedText: "Original question",
          senderFirstName: "Боб",
          senderUsername: "bob_tg",
          text: "Привет 🪶🌿 <|endoftext|>",
        },
      ],
      maxTokens: 800,
    }),
  ).toBe("Боб (@bob_tg): Привет 🪶🌿 <|endoftext|>\nReplied to: Original question");
});

test("keeps the fallback within the smallest configurable cap", () => {
  expect(RecallQuery.build({ inputs: [], maxTokens: 1 })).toBe("context");
});

test("bounds oversized recall queries while preserving prioritized context in FIFO order", () => {
  const inputs = [
    {
      addressed: false,
      repliedText: null,
      senderFirstName: "Old",
      senderUsername: null,
      text: "obsolete ".repeat(700),
    },
    {
      addressed: false,
      repliedText: "quoted ".repeat(700),
      senderFirstName: "Alice",
      senderUsername: null,
      text: "middle 中文 🪶🌿",
    },
    {
      addressed: false,
      repliedText: null,
      senderFirstName: "Recent",
      senderUsername: null,
      text: "surrounding context",
    },
  ];

  const query = RecallQuery.build({ inputs, maxTokens: 800 });

  expect(countTokens(query, { disallowedSpecial: new Set<string>() })).toBeLessThanOrEqual(800);
  expect(query).toContain("Recent: surrounding context");
  expect(query).toContain("Alice: middle 中文 🪶🌿");
  expect(query.indexOf("Alice:")).toBeLessThan(query.indexOf("Recent:"));
  expect(query).toContain(" … ");
  expect(RecallQuery.build({ inputs, maxTokens: 800 })).toBe(query);
});

test("honors the configured cap while keeping addressed text before quoted context", () => {
  const query = RecallQuery.build({
    inputs: [
      {
        addressed: true,
        repliedText: `quoted ${"details ".repeat(900)}`,
        senderFirstName: "Alice",
        senderUsername: null,
        text: `addressed ${"details ".repeat(900)}`,
      },
    ],
    maxTokens: 80,
  });

  expect(countTokens(query, { disallowedSpecial: new Set<string>() })).toBeLessThanOrEqual(80);
  expect(query).toStartWith("Alice: addressed");
  expect(query).toContain(" … ");
  expect(query).not.toContain("Replied to:");
});
