# Science Olympiad practice site — working context

Two middle schoolers (Arsh, Anayat) take 30-question practice tests. Their dad is the
coach: he uploads study material, generates questions, and approves them before students
see anything. One deployed site, three roles, no login — students pick a name, the coach
side is gated by a passcode checked server-side.

## Deployment facts

- Region is **us-west-2**, not the `us-east-1` default. Always pass `-Region us-west-2`.
- Lambda `sci-oly-api`, DynamoDB `sci-oly-data`, IAM role `sci-oly-lambda-role`.
- Deploy: `cd deploy; Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass; .\deploy.ps1 -Region us-west-2`
- Windows PowerShell 5.1. The user follows written steps carefully but isn't a developer —
  give one command at a time and say what output to expect.
- Model is Gemini, not Claude — Claude Max (a claude.ai/Claude Code subscription) doesn't
  cover API calls from custom code; that would need a separate, pay-per-token Anthropic
  API key, which this app doesn't use. Gemini key lives in the Lambda's env vars.
- **`deploy.ps1`'s `$Model` default (`gemini-flash-latest`) doesn't match `deploy.sh`'s or
  `index.mjs`'s own fallback (`gemini-3.7-flash`).** Since deploys always go through
  `deploy.ps1`, the actually-deployed model has been `gemini-flash-latest` this whole
  time — confirmed by reading the live Lambda's env var directly, not by reading the code.
  Don't assume `gemini-3.7-flash` is what's running; check
  `aws lambda get-function-configuration --function-name sci-oly-api --region us-west-2
  --query "Environment.Variables.MODEL"` if it matters.

## Pitfalls already paid for — don't re-derive these

- **A function URL needs both `lambda:InvokeFunctionUrl` and `lambda:InvokeFunction`
  resource-policy statements, or every request 403s** (auth type NONE, policy looks
  correct — hard to diagnose). The second statement uses the valueless
  `--invoked-via-function-url` flag, not `--function-url-auth-type` (that flag only pairs
  with `InvokeFunctionUrl`). Both are folded into `deploy.ps1`/`deploy.sh`; verified against
  a real deploy.
- **CORS is configured on the Function URL, not in the handler.** The URL layer answers
  OPTIONS itself; the function is never invoked for preflight. Returning CORS headers from
  the handler *as well* sends duplicates and browsers reject that just as hard as none.
  `deploy.ps1` applies the CORS config on every run so existing deployments get fixed.
- **Uploads cap at 4 MB.** Lambda URLs accept 6 MB and base64 inflates by a third. Users
  split large PDFs by chapter, which also produces better outlines.
- **Answers are withheld until submit.** `getTest` strips the answer and explanation;
  `submitTest` grades server-side by comparing chosen option *text*, so option order can be
  shuffled without tracking a permutation. Don't "simplify" this by sending answers down.
- **`answer` has two shapes, and `multiSelect` may be absent.** A bare integer means
  single-select (still what Gemini generates and what every existing question used before
  multi-select existed); an array of integers means multi-select, graded all-or-nothing.
  `multiSelect` missing/undefined means single-select — never assume the key is present.
  Options are 2–6 items, not a fixed 4. Gemini generation itself is untouched (always
  4 options, single answer) — multi-select and non-4-option questions only come from the
  coach hand-editing a question in the review queue.
- **`needsImage`/`hasImage` are optional booleans, same shape convention as
  `multiSelect`.** Missing/undefined means false for both — never assume either key is
  present on an older question row. `needsImage` is set once at import time (true when a
  diagram couldn't be reasonably word-described) and never changes afterward; `hasImage`
  flips true only via `attachImage` and false via `removeImage`. Neither is in
  `updateQuestion`'s patchable field whitelist — they're only ever written by those two
  actions and by import, never by the free-text "Save edits" path.
- **`section` and `synthesized` are optional fields, same absent-means-default
  convention.** `section` (string, `""` default) is the named part of an exam a question
  was printed under (e.g. "Nervous System") — exams commonly restart question numbering
  per section, so two questions can share the same `originalNumber` while being totally
  different content; `section` disambiguates them in the review-queue tag
  (`sourceLabel — section, Q{originalNumber}`). Nothing in storage enforces numbering
  uniqueness — purely a display fix. `synthesized` (boolean, `false` default) is true
  only when the *source* question wasn't already multiple-choice (short answer,
  fill-in-the-blank, "explain why") and Gemini wrote 3 wrong options to accompany the 1
  correct answer read from the key, turning it into an ordinary MCQ — flagged in the
  review queue since it's the one place import questions aren't purely verbatim; read
  the AI-written distractors with extra scrutiny before approving.
- **`kind` is an optional field, same absent-means-default convention.** Missing means
  `"mcq"` (every question before labeling questions existed, and everything
  `generateBatch` still writes). `"label"` is a multi-blank diagram-labeling question
  (e.g. "(a-f) label the parts of this diagram") — it stores `parts: [{letter, answer}]`
  instead of `options`/`answer`/`multiSelect`, always has `needsImage: true` (forced
  server-side regardless of what Gemini reports — the question is definitionally about
  the diagram), and is graded with **partial credit per part**, not all-or-nothing like
  multi-select. A student picks one word-bank entry per letter (`getTest` sends `letters`
  + a shuffled `bank` of the correct terms, no distractors — same "compare by text against
  the server's own data" grading primitive as everything else); free-text label answers
  were deliberately avoided for the same reason free-response grading was ruled out for
  synthesized MCQ. `"match"` (a term/definition matching exercise) reuses this exact same
  mechanism — same `parts: [{letter, answer}]` shape (`letter` holds the printed term
  instead of a diagram letter), same partial-credit dropdown-per-row grading via the
  shared `labelResult` helper — the only differences are `needsImage` is never forced true
  (matching exercises are text-only) and the frontend renders the term as plain text
  instead of an uppercase letter tag (`Test.jsx`, `q.kind === "match"` check). Anywhere in
  the code that branches on `kind === "label"` for storage/grading/validation purposes
  should also include `"match"` — search for `"label"` before assuming a check is
  complete for both.
- **`getTest` has two modes and takes `student`.** Without `examKey` it's the random practice
  test: questions ordered least-recently-seen first (never-served, then longest-ago), then 30
  drawn at random from the top 60 so a fully-cycled bank doesn't harden into serving the same
  oldest 30 forever. With `examKey` it serves one whole imported exam in printed order and skips
  the repeat-avoidance entirely — sitting the same paper twice is the point. `student` is
  optional and absent just falls back to the old memoryless uniform draw, so the action stays
  callable without it. Option order is still shuffled in *both* modes — grading compares chosen
  option *text*, so it costs nothing and stops answer-position memorisation on a re-sit.
- **`ATTEMPT#` rows carry `questionIds`** — the ids `getTest` served, written by `submitTest`
  and read back by `seenRanks` (last 12 attempts, newest-first, first sighting wins). Rows
  written before this existed have no `questionIds`; missing means "no record", same
  absent-means-default convention as everything else here. `getScores` and `allScores` project
  explicit fields, so this never reaches the score plot or the coach dashboard — keep it that
  way if you add a reader.
- **Exam blocks are derived, not stored.** `examBlocks()` groups approved questions by
  `sourceLabel` (missing/empty → `"Generated"`, which is where `generateBatch` output lands since
  it writes no `sourceLabel`), drops any group under `MIN_SOURCE` (10), orders within a group by
  `createdAt`, and splits a group over `MAX_SITTING` (60) into `ceil(n / TARGET_SITTING)` parts
  of 50-ish. **One helper feeds both `listSubjects` (counts) and `getTest` (questions)** so the
  two can never disagree about what a block contains — don't reimplement either side. Ordering
  is `createdAt` specifically because it's append-only: importing another exam extends the end
  rather than renumbering, so a block a student is midway through keeps its contents.
- **`sourceLabel` is not in `updateQuestion`'s patchable whitelist**, same as
  `needsImage`/`hasImage`. That used to be cosmetic; it isn't any more, because `sourceLabel`
  drives the exam dropdown — a typo at import time (`"Berkeley Invitational"` vs
  `"BerkeleyInvitational"` actually happened) splits one exam into two labels, and the smaller
  half falls under `MIN_SOURCE` and becomes unreachable in exam mode. There is no in-app way to
  fix it; it takes a direct table write.
- **The deploy IAM user can `PutItem` and `DeleteItem` but *not* `UpdateItem`** (see
  `deploy/iam-policy.json`). To patch one field on a row from the CLI, read the whole item, change
  the field, and `put-item` it back under the same pk/sk — that replaces in place. Guard it with
  `--condition-expression "attribute_exists(sk)"` so a wrong id fails loudly instead of silently
  creating a stray row.
- **`correct` on an `ATTEMPT#` row can be fractional, not always an integer.** Labeling
  questions' partial credit means `submitTest` sums fractional per-question scores, then
  rounds to 1 decimal once before writing the row. Every reader (`ScorePlot.jsx`,
  `ScoreBoard`, the results header) just formats whatever number is there — don't add a
  `Number.isInteger(correct)` assumption anywhere in a future change.
- **Exam import has two extraction modes, chosen per-import in the coach UI.** "Full PDF"
  (default) sends the PDF as Gemini inline vision data, same as always — it can read
  color/bold-only answer markings and see diagrams directly. "Text extract" runs
  `pdfjs-dist` client-side (`extractPdfText` in `api.js`) and sends only the extracted
  text, at far lower token cost — added after Gemini's monthly spend cap got hit
  mid-import. In text mode, Gemini can't see color/bold-only markings (only an explicit
  textual answer indicator survives) and can't see diagrams at all (only infer one
  existed from surrounding wording) — `importExamBatch` adjusts its prompt wording based
  on `testFile.kind`/`keyFile.kind` (`"text"` vs `"pdf"`, the same shape convention
  `readFile` already uses) rather than a separately-plumbed flag. This is a deliberate,
  accepted quality/cost tradeoff — text-mode imports need more careful manual review.
- **`scenarioId` is an optional field, same lazily-fetched-sibling-record pattern as
  `needsImage`/`hasImage`.** Case-study exams (seen first in Disease Detectives) run a
  shared narrative passage — sometimes with a table — under several consecutive
  sub-questions ("Scenario: Lake Event GI Outbreak" feeding ~19 questions). Rather than
  duplicating that text into every question's own stem, it's stored once as a
  `SCENARIO#{id}` row (sibling of `SRC#`/`IMAGE#` under the same `SUBJECT#` pk) and
  fetched lazily via `getScenario` (public, same trust level as `getTest`/`getImage`).
  Missing/undefined `scenarioId` means no scenario, same convention as every other
  optional field here. **Dedup is server-side, by exact title match** (`resolveScenario`
  in `index.mjs`) — a scenario's sub-questions commonly span more than one 10-question
  import batch, and Gemini has no way to reference a DynamoDB id it created in an earlier
  call, so each batch just repeats the same `scenarioTitle`/`scenarioText` verbatim on
  every question that shares it, and the server reuses-or-creates the row by matching
  the title string. Charts/diagrams inside a scenario still go through the existing
  per-question `needsImage`/`attachImage` mechanism unchanged — there's no scenario-level
  image, so two sibling questions needing the same chart each get it attached separately.
  **Known gap:** deleting the last question referencing a scenario does not clean up the
  orphaned `SCENARIO#` row (no reference-counting) — same "manual cleanup, not automatic"
  posture as everything else under Known issues. If a full-table wipe like the one done
  earlier this project is ever repeated, remember `SCENARIO#` rows too.
- **A case-study exam with no answer key at all gets its synthesized answers *computed*
  by the model, not read from a key.** Most case-study sub-questions are calculations
  ("Compute the relative risk") or short definitions, which the existing synthesized-MCQ
  path already targets — but with no key, Gemini has to derive the correct value itself
  from the scenario's own stated data rather than read a stated answer. The prompt asks
  it to show its work in `explanation` for exactly this reason; treat these as needing
  closer manual verification than an ordinary synthesized question, since there's no
  ground truth to check against besides doing the arithmetic yourself.
- **Gemini 3.x rejects `temperature`, `top_p`, `top_k`.** Don't add them.
- Uploaded files are never stored — each is condensed to an outline, and generation draws
  on the accumulated outlines. This is deliberate: keeps the table small and lets the bank
  grow over a season without re-uploading.
- PowerShell 5.1 kills scripts on native-command stderr. `deploy.ps1` wraps every AWS call
  in `Invoke-Aws` for this reason. Keep using it; don't add bare `aws` calls or backtick
  line continuations.
- **The Lambda's reserved concurrency is 20, not the original 5.** A generic
  `Request failed (429)` with no error detail is AWS throttling the function itself, not
  Gemini's rate limit (our handler never returns 429 - that status only reaches the
  frontend from AWS's own throttle response, which has no `error` field so `api.js` falls
  back to the generic message). 5 was too tight for the app's own normal concurrency:
  opening a subject fires 3 parallel calls from `SubjectWorkspace.reload()` alone, plus
  `Coach`'s `refreshSubjects` and `ScoreBoard`'s `allScores` alongside it, and React
  StrictMode doubles all of that in the dev server. If 429s show up again, raise this
  further rather than assuming it's a Gemini quota issue.
- **`gemini-3.7-flash` can take 2+ minutes on a two-PDF exam-import call, and occasionally
  returns a transient 503 ("high demand, try again later") after all that wait.** Confirmed
  via CloudWatch: one `importExamBatch` call ran 134s before failing with a 503. The Lambda
  timeout is 300s (was 180) to give that headroom, and `api.js`'s `call()` now retries
  429/5xx responses twice with backoff before surfacing an error, so one transient overload
  doesn't kill an entire import. If imports still fail outright, check CloudWatch logs
  (`aws logs filter-log-events --log-group-name /aws/lambda/sci-oly-api ...` — the deploy
  IAM user already has `logs:` read permissions scoped to this log group) before assuming
  it's a code bug.

## Standing decisions

- **Every generated question goes through the coach's review queue.** Never auto-approve.
  A wrong answer key teaches a wrong fact before a competition — worse than no practice.
- Batch generation five at a time so a failure loses one batch, not the whole job.
- **A student gets two ways to practise, and both are kept deliberately.** The random test
  rotates through the bank without repeating; the exam mode sits one real paper start to
  finish. They answer different needs — spaced coverage vs. rehearsing an actual tournament
  test — so don't collapse them into one. Repeat-avoidance is never applied to exam mode.
- **Duplicate questions are found and deleted by the coach, never automatically.** Identical
  wording is not proof of a duplicate: the same stem against a different attached diagram is a
  genuinely different question (Pembroke's "Identify the type of epicurve." is printed three
  times against three different charts). Any duplicate tooling proposes and the coach disposes,
  and image-bearing matches are held back from bulk actions entirely.
- Design language is a lab-notebook / engineering-graph-paper direction: Zilla Slab display,
  IBM Plex Sans/Mono, grid background, hand-plotted score line. The score plot on each
  subject card is the signature element. Don't flatten it into a generic dashboard.
- Costs must stay near zero. Prefer reusing DynamoDB over adding services.

## Planned events

Anatomy & Physiology, Heredity, Disease Detectives, Crime Busters, Circuit Lab, Food
Science. Image needs differ sharply by event, which matters for the image-storage work
below — don't build one generic "attach a photo" system and assume it fits everything:

- **Anatomy** is image-first — identify the labelled structure — with no verbal fallback
  possible. This is the event that actually needs real uploaded/attached photos.
- **Heredity** needs pedigree charts and Punnett squares. These read as diagrams built from
  structured data (who's affected, which alleles) rather than photos — probably better
  generated/described than stored as an uploaded image. Needs more design thought before
  treating it the same as Anatomy.
- **Disease Detectives** needs epi curves and attack-rate tables — also more "structured
  data rendered as a chart" than "photo of a page."
- **Circuit Lab** schematics usually survive being described in words (see below) — this
  event mostly doesn't need the image subsystem at all.
- **Crime Busters** and **Food Science** are largely text and need few images.

## Known issues

- **Exam import's dedup instruction may still be over-aggressive on a mostly-duplicate
  paper — partially mitigated, not eliminated.** Originally found by re-importing an
  already-fully-imported paper and seeing a literal empty response from Gemini for every
  batch; separately, a genuinely first-time import of a different paper also returned an
  empty batch sandwiched between two batches with real content, which turned out to be a
  *different* bug (see the numbering fix below) rather than dedup itself — so the
  dedup-specific risk was never conclusively confirmed or ruled out on its own. Batching
  is no longer range-based (see "Approved but unbuilt"), and the frontend now requires
  **two consecutive** zero-added batches before stopping an import rather than one, which
  halves the chance one bad batch truncates an import early — but doesn't fix the
  underlying risk that Gemini might treat "mostly covered by the stems list" as "entirely
  covered." If an import's final question count looks low relative to the paper's actual
  length, check CloudWatch for `importExamBatch: Gemini returned N item(s)` — a 0 there
  on a paper that shouldn't be a near-total duplicate is this issue resurfacing.

- **Dedup also fails the *other* way, and that one is confirmed.** Passing existing stems to
  Gemini stops neither cross-import nor intra-import repeats. Measured against the live table
  on 2026-09-22, before cleanup: Disease Detective held 307 rows for 229 distinct questions and
  Food Sciences 245 for 206. Two separate failure shapes —
  **(a) a whole paper re-imported under a second label**: `BullSO Invitational` (83) and
  `BullSO26` (91) in Disease Detective shared 76 identical stems, and because the label differs
  nothing flagged it; and **(b) duplicates inside a single import**: `CoreMCQ` in Food Sciences
  wrote 150 rows for 112 distinct questions, the copies sharing *both* `section` and
  `originalNumber`, so consecutive batches re-extracted the same questions despite the stems
  list. Effect on students is worse than it sounds — at 39 redundant rows in a 245 bank, roughly
  every other 30-question test contained some question twice *in the same sitting*.
  Both were cleaned up manually (1106 rows → 981, zero redundancy) and the coach UI now has a
  duplicate finder, but **the import path itself is unchanged** — a fresh import can still do
  this. Check the duplicate finder after any large import.

- **Deleting a question still doesn't clean up its `SCENARIO#` row, and this has now actually
  happened.** 14 orphaned scenario rows existed as of 2026-09-22 — 12 in Circuit Lab
  ("Resistor Ladder Circuit with 7 Resistors", "Dipole at x = −2 and x = +2", …) and 2 in
  Disease Detective. Dead rows only, nothing user-visible, same manual-cleanup posture as the
  rest of this section — but it's no longer hypothetical. Worth checking after any bulk delete:
  a scenario whose id no `Q#` row references any more is an orphan. (The 76-row BullSO26
  deletion orphaned none, because each duplicate shared its scenario with the copy that stayed.)

## Approved but unbuilt

Sample exam PDFs (three Circuit Lab tournaments, some with separate answer keys) live in
`exams/` for testing the import pipeline. Exam import (verbatim extraction, test+key
pairing, original question numbering, dedup) is built — see `importExamBatch` in the
Lambda. Image-carrying questions are also built now, as **one generic mechanism used
identically across every event**, replacing the event-specific split this section used
to speculate about (generated diagrams for Heredity/Disease Detectives vs. real photos
for Anatomy):

- **Any diagram-dependent question always gets `needsImage: true` — there is no
  word-description carve-out anymore.** Circuit schematics used to be folded straight
  into the question text when judged "simple enough to describe" (`needsImage: false`),
  but this was removed after a real import: a two-stage resistor ladder network with two
  tap points got word-described in a way that was technically parseable but risked
  misstating which component connected to which node — exactly the kind of subtle error
  prose is bad at catching and a real image eliminates outright. Every event now behaves
  identically: extract the question verbatim — question, options, correct answer — and
  flag `needsImage: true`, instead of being silently dropped. The coach then manually attaches an image to that
  question in the review queue (a cropped screenshot of the source PDF, or a real photo
  for Anatomy) via `attachImage`/`removeImage`/`getImage` in the Lambda. A question
  flagged `needsImage` can't be approved until an image is attached — guarded both in the
  review UI (`QuestionEditor`) and server-side in `updateQuestion`.
- Images are stored as separate `IMAGE#{questionId}` DynamoDB records, not embedded on
  the question item, fetched lazily per question, downscaled to 800px in the browser
  first (`readImageForAttach` in `api.js`, JPEG quality 0.82 — comfortably under the
  400 KB item limit). Auto-cropping figures from PDFs was considered and rejected:
  bounding-box errors pair a question with a neighbouring figure, which is worse than no
  image — attaching stays fully manual.

Nothing about this is Anatomy-specific: the coach can attach an image to any question —
imported or generated — at any time, not only ones import flagged.

**Import batching is dedup-driven, not numeric-range-based.** `importExamBatch` no
longer takes `rangeStart`/`rangeEnd` — a real exam (`exams/Anatomy and Physiology
B-TEST.pdf`) turned out to restart question numbering inside each named section, so "Q11"
existed three times as three unrelated questions and a numeric range like "11-20" pulled
mismatched content across sections into one batch, or matched nothing at all. Each call
now asks for "up to 10 questions not already in these stems," reusing the existing dedup
mechanism as free continuation state (anything written by an earlier call in the same
run is already in the next call's stems). The frontend loops up to
`MAX_IMPORT_BATCHES = 15` times, stopping after two consecutive zero-added calls — no
more coach-entered "approximate total questions." The `section` field (see Pitfalls)
disambiguates same-numbered questions from different sections in the review queue.

**Short-answer/fill-in-the-blank/"explain why" questions are imported as synthesized
MCQ, not dropped.** When the source isn't already multiple-choice, Gemini reads the
correct answer from the key and writes 3 plausible wrong options to make an ordinary
4-option question, flagged `synthesized: true` (see Pitfalls) for extra coach scrutiny.
This was chosen over building a separate free-response question type with self-grading —
keeps every question gradable the exact same server-side way, no changes to `getTest`/
`submitTest`/`correctTexts`/`isCorrect`/the test-taking UI at all.

**Multi-blank diagram-labeling ("(a-f) label the parts of this diagram") is built as its
own `kind: "label"`** (see Pitfalls) — found to be common enough on real Anatomy exams
(discovered when an import only surfaced 1 of 3 expected image questions; the other two
turned out to be exactly this format) to be worth its own data shape rather than staying
skipped. When a labeling question has a riding-along single-answer sub-question (e.g.
"(a-f) label this diagram... g. what type of structure is labelled 'B'?"), import
extracts that sub-question as a separate ordinary `"mcq"` item alongside the `"label"`
item for the blanks — both need their own image attached. **Multi-pair matching
exercises are now built too, as `kind: "match"`** (see Pitfalls) — the whole matching set
(all terms + definitions) becomes one question item, reusing the labeling mechanism's
`parts` storage and partial-credit grading verbatim, just without a forced image.

**Case-study questions (a shared scenario/passage feeding many sub-questions, common in
Disease Detectives) are built via the `scenarioId`/`SCENARIO#` mechanism** (see Pitfalls)
— discovered the same way labeling questions were, by the coach flagging a specific page
that wasn't importing usefully. A question that asks the student to draw or sketch
something (e.g. "draw the epicurve on your answer sheet") is skipped, same posture as
breadboard/hands-on tasks below.

Skip breadboard/hands-on tasks entirely (already enforced in the import prompt).
Deduplicate on import — the three sample Circuit Lab exams overlap heavily on GFCI, fuses
vs. breakers, three-way switches, transformer ratios, and KCL-as-charge-conservation;
`importExamBatch` passes existing question stems to Gemini and asks it to skip repeats,
same pattern `generateBatch` already uses.

**Division B/C screening is a fuzzy, prompt-only judgment call — there's no explicit
per-question tagging to rely on.** Some practice papers found online cover Division B and
C together in one document. The import prompt asks Gemini to keep anything Division-B-
level or overlapping both divisions (erring toward keeping when unsure), and silently
skip only content that's clearly Division-C-specific (calculus/logarithms/advanced
statistics, or coursework a middle schooler wouldn't have — AC circuit theory, organic
chemistry mechanisms, etc.), the same silent-skip posture as hands-on tasks. This is
inherently less precise than the other skip rules (hands-on tasks, drawing tasks), which
are structurally obvious rather than a subject-matter judgment — if a coach ever
notices a Division-C question slipped through (or a legitimate B question got skipped),
that's this heuristic being imperfect, not a bug to chase down in code.
