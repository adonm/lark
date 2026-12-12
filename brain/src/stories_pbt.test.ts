import assert from "node:assert/strict";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/node";
import { evalPassage, flagsSlice, parseTwee } from "./stories.ts";
import { tweeFromText } from "./story_import.ts";

const TRICKY_TOKENS = [
  "hello",
  "world",
  "::",
  "\n:: Fake\n",
  "[[Link->Nowhere]]",
  "<<set $x to 1>>",
  "<script>alert(1)</script>",
  "word".repeat(160), // 640-char single token with no spaces!
  "émoji🦊",
  "   ",
  "\r\n\r\n",
  "\"quoted\"",
  "''",
];

propTest(
  "tweeFromText always produces a valid, reachable Twee 3 story that evaluates to an ending",
  property(
    gen.string({ maxLength: 60 }),
    gen.array(gen.constantFrom(...TRICKY_TOKENS), { minLength: 0, maxLength: 30 }),
    gen.int({ min: 1, max: 6 }),
    (title, words, maxPassages) => {
      const text = words.join(" ");
      const twee = tweeFromText(title, text, { maxPassages });
      const story = parseTwee(twee);
      assert.ok(story.passages.length >= 1 && story.passages.length <= maxPassages);
      // Walk the linear story from start to an explicit end passage.
      const flags = flagsSlice(story);
      let idx = story.start;
      for (let step = 0; step < maxPassages + 1; step++) {
        const evaluated = evalPassage(story, idx, flags);
        const passage = story.passages[idx];
        assert.ok(passage !== undefined);
        if (passage.end) return;
        assert.ok(evaluated.choices.length >= 1, "non-end passage must have a choice");
        idx = evaluated.choices[0]!.target;
      }
      assert.fail("story did not reach an end passage");
    },
  ),
);
