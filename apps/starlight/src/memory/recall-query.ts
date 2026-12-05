import { isWithinTokenLimit } from "gpt-tokenizer/encoding/o200k_base";
import type { InputPayload } from "@/conversation/run-artifacts";

export namespace RecallQuery {
  const ENCODE_OPTIONS = { disallowedSpecial: new Set<string>() };

  type Input = Pick<InputPayload, "addressed" | "repliedText" | "senderFirstName" | "senderUsername" | "text">;

  interface Segment {
    readonly addressed: boolean;
    readonly body: string;
    readonly inputOrdinal: number;
    readonly kindOrdinal: number;
    readonly label: string;
  }

  export function build(options: { readonly inputs: readonly Input[]; readonly maxTokens: number }) {
    // In multi-member group chats, querying on ambient CONTEXT MESSAGEs pulls
    // unrelated members' facts into the reply. Restrict recall to addressed turns
    // whenever any exist in the batch.
    const addressedInputs = options.inputs.filter((input) => input.addressed);
    const activeInputs = addressedInputs.length > 0 ? addressedInputs : options.inputs;

    // Hindsight counts o200k_base tokens against the same cap we configure, and
    // since 0.10.3 truncates rather than rejecting. Spending the budget here keeps
    // which segments survive under our control.
    const segments = activeInputs.flatMap((input, inputOrdinal): Segment[] => {
      const speaker =
        input.senderUsername === null ? input.senderFirstName : `${input.senderFirstName} (@${input.senderUsername})`;

      return [
        {
          addressed: input.addressed,
          body: input.text,
          inputOrdinal,
          kindOrdinal: 0,
          label: `${speaker}: `,
        },
        ...(input.repliedText === null
          ? []
          : [
              {
                addressed: input.addressed,
                body: input.repliedText,
                inputOrdinal,
                kindOrdinal: 1,
                label: "Replied to: ",
              },
            ]),
      ];
    });

    // The one-token fallback keeps every validated positive cap representable, including
    // empty or pathological batches where no labeled segment can fit.
    const fullQuery = render(segments) || "context";

    if (isWithinTokenLimit(fullQuery, options.maxTokens, ENCODE_OPTIONS) !== false) return fullQuery;

    // Recall only selects durable memories; every frozen input still reaches the model.
    // Spend this narrower budget on addressed and recent text, then restore FIFO for retrieval.
    const prioritized = segments.toSorted(
      (left, right) =>
        Number(right.addressed) - Number(left.addressed) ||
        right.inputOrdinal - left.inputOrdinal ||
        left.kindOrdinal - right.kindOrdinal,
    );

    const selected: Segment[] = [];
    let exhausted = false;

    for (const segment of prioritized) {
      if (exhausted) continue;

      const completeFits =
        isWithinTokenLimit(render([...selected, segment]), options.maxTokens, ENCODE_OPTIONS) !== false;

      if (completeFits) selected.push(segment);

      if (!completeFits) {
        // Preserve both ends of the last useful segment rather than losing either its topic
        // or conclusion; encode every candidate because characters are not token-equivalent.
        // oxlint-disable-next-line typescript/no-misused-spread -- slicing code points must not split UTF-16 surrogate pairs
        const characters = [...segment.body];
        let lower = 1;
        let upper = characters.length - 1;
        let fitting: Segment | null = null;

        while (lower <= upper) {
          const length = Math.floor((lower + upper) / 2);
          const prefixLength = Math.ceil(length / 2);

          const fragment = {
            ...segment,
            body: `${characters.slice(0, prefixLength).join("")} … ${characters.slice(-Math.floor(length / 2)).join("")}`,
          };

          if (isWithinTokenLimit(render([...selected, fragment]), options.maxTokens, ENCODE_OPTIONS) !== false) {
            fitting = fragment;
            lower = length + 1;
            continue;
          }

          upper = length - 1;
        }

        if (fitting !== null) selected.push(fitting);
        exhausted = true;
      }
    }

    return render(selected) || "context";
  }

  function render(segments: readonly Segment[]) {
    return segments
      .toSorted((left, right) => left.inputOrdinal - right.inputOrdinal || left.kindOrdinal - right.kindOrdinal)
      .map((segment) => `${segment.label}${segment.body}`)
      .join("\n")
      .trim();
  }
}
