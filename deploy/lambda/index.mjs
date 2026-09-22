import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  PutCommand,
  QueryCommand,
  GetCommand,
  DeleteCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const TABLE = process.env.TABLE_NAME;
const MODEL = process.env.MODEL || "gemini-3.7-flash";
const COACH_PIN = process.env.COACH_PIN || "";
const STUDENTS = (process.env.STUDENTS || "Arsh,Anayat").split(",").map((s) => s.trim());

// CORS is handled by the Function URL configuration, not here. Returning
// the headers from the function too would send duplicates on every real
// response, which browsers reject just as hard as sending none.
const JSON_HEADERS = { "content-type": "application/json" };

const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const ok = (body) => ({ statusCode: 200, headers: JSON_HEADERS, body: JSON.stringify(body) });
const bad = (code, message) => ({ statusCode: code, headers: JSON_HEADERS, body: JSON.stringify({ error: message }) });

function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/* ---------- Gemini ---------- */

const QUESTION_SCHEMA = {
  type: "ARRAY",
  items: {
    type: "OBJECT",
    properties: {
      question: { type: "STRING" },
      options: { type: "ARRAY", items: { type: "STRING" }, minItems: 4, maxItems: 4 },
      answer: { type: "INTEGER" },
      explanation: { type: "STRING" },
      topic: { type: "STRING" },
    },
    required: ["question", "options", "answer", "explanation", "topic"],
    propertyOrdering: ["question", "options", "answer", "explanation", "topic"],
  },
};

async function gemini({ parts, systemInstruction, schema, maxOutputTokens = 8192 }) {
  const body = {
    contents: [{ role: "user", parts }],
    generationConfig: { maxOutputTokens },
  };
  if (systemInstruction) body.systemInstruction = { parts: [{ text: systemInstruction }] };
  if (schema) {
    body.generationConfig.responseMimeType = "application/json";
    body.generationConfig.responseSchema = schema;
  }

  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-goog-api-key": process.env.GEMINI_API_KEY,
      },
      body: JSON.stringify(body),
    }
  );

  if (!res.ok) {
    const detail = await res.text();
    throw new Error(`Gemini API returned ${res.status}: ${detail.slice(0, 400)}`);
  }

  const data = await res.json();
  if (data.promptFeedback?.blockReason) {
    throw new Error(`Gemini refused the request (${data.promptFeedback.blockReason}).`);
  }

  const candidate = data.candidates?.[0];
  if (!candidate) throw new Error("Gemini returned no response.");

  // Gemini 3 can emit internal reasoning parts alongside the answer; skip those.
  const text = (candidate.content?.parts || [])
    .filter((p) => typeof p.text === "string" && !p.thought)
    .map((p) => p.text)
    .join("");

  if (!text) {
    throw new Error(
      candidate.finishReason === "MAX_TOKENS"
        ? "Gemini ran out of output space. Try a smaller batch."
        : `Gemini returned nothing (finish reason: ${candidate.finishReason || "unknown"}).`
    );
  }
  return text;
}

// Models sometimes wrap JSON in prose or fences, and a truncated response
// leaves a dangling object. Salvage what parses.
function parseQuestionArray(raw) {
  let text = raw.replace(/```json/gi, "").replace(/```/g, "").trim();
  const start = text.indexOf("[");
  if (start === -1) throw new Error("Model did not return a JSON array");
  text = text.slice(start);
  try {
    return JSON.parse(text);
  } catch {
    const lastComplete = text.lastIndexOf("}");
    if (lastComplete === -1) throw new Error("Could not parse model output");
    return JSON.parse(text.slice(0, lastComplete + 1) + "]");
  }
}

function validQuestion(q) {
  return (
    q &&
    typeof q.question === "string" &&
    q.question.length > 10 &&
    Array.isArray(q.options) &&
    q.options.length === 4 &&
    q.options.every((o) => typeof o === "string" && o.length > 0) &&
    Number.isInteger(q.answer) &&
    q.answer >= 0 &&
    q.answer <= 3 &&
    typeof q.explanation === "string"
  );
}

// Exam import allows what generateBatch's fixed 4-option/single-answer
// schema doesn't: true/false, 2-6 options, multi-select, and multi-blank
// diagram-labeling ("kind": "label"), matching what the review editor
// already supports.
const EXAM_QUESTION_SCHEMA = {
  type: "ARRAY",
  items: {
    type: "OBJECT",
    properties: {
      originalNumber: { type: "INTEGER" },
      // Exams commonly restart question numbering inside each named section
      // (e.g. three unrelated questions all printed as "Q11"), so the raw
      // number alone isn't a reliable identifier - the section disambiguates.
      section: { type: "STRING" },
      // "mcq" (ordinary or true/false, including synthesized), "label"
      // (multi-blank diagram labeling), or "match" (a term/definition
      // matching exercise) - see "parts" below for the latter two. Both
      // leave options/answer/multiSelect unset; an "mcq" item leaves parts
      // unset - real validation of which fields are required lives in
      // validExamQuestion, not this schema, so Gemini is never forced to
      // fill in a field that doesn't apply to the kind it picked.
      kind: { type: "STRING" },
      question: { type: "STRING" },
      options: { type: "ARRAY", items: { type: "STRING" } },
      // Requested as an array even for single-answer questions - Gemini's
      // schema format can't express "integer OR array of integers".
      answer: { type: "ARRAY", items: { type: "INTEGER" } },
      multiSelect: { type: "BOOLEAN" },
      needsImage: { type: "BOOLEAN" },
      // True only when the source question wasn't already multiple-choice
      // (short answer, fill-in-the-blank, "explain why") and Gemini wrote
      // 3 wrong options to accompany the 1 correct answer from the key.
      synthesized: { type: "BOOLEAN" },
      // "label": one entry per lettered blank on a diagram, e.g. {letter:
      // "a", answer: "Axon"}. "match": one entry per left-column term,
      // e.g. {letter: "Nosocomial Disease", answer: "A disease acquired
      // in a healthcare facility"} - same shape, "letter" just holds the
      // printed term instead of a diagram letter.
      parts: {
        type: "ARRAY",
        items: {
          type: "OBJECT",
          properties: { letter: { type: "STRING" }, answer: { type: "STRING" } },
          required: ["letter", "answer"],
          propertyOrdering: ["letter", "answer"],
        },
      },
      explanation: { type: "STRING" },
      topic: { type: "STRING" },
      // Both empty/absent means this question has no shared context.
      // Repeated verbatim on every sibling question that shares one - see
      // resolveScenario, which dedups by exact title server-side rather
      // than asking Gemini to track a scenario across separate batch calls.
      scenarioTitle: { type: "STRING" },
      scenarioText: { type: "STRING" },
    },
    required: [
      "originalNumber",
      "section",
      "kind",
      "question",
      "needsImage",
      "synthesized",
      "explanation",
      "topic",
    ],
    propertyOrdering: [
      "originalNumber",
      "section",
      "kind",
      "question",
      "options",
      "answer",
      "multiSelect",
      "needsImage",
      "synthesized",
      "parts",
      "scenarioTitle",
      "scenarioText",
      "explanation",
      "topic",
    ],
  },
};

function validExamQuestion(q) {
  if (
    !q ||
    !Number.isInteger(q.originalNumber) ||
    typeof q.question !== "string" ||
    q.question.length <= 3 ||
    typeof q.explanation !== "string"
  ) {
    return false;
  }
  if (q.kind === "label" || q.kind === "match") {
    return (
      Array.isArray(q.parts) &&
      q.parts.length >= 2 &&
      q.parts.length <= 15 &&
      q.parts.every(
        (p) => p && typeof p.letter === "string" && p.letter.trim() && typeof p.answer === "string" && p.answer.trim()
      )
    );
  }
  return (
    Array.isArray(q.options) &&
    q.options.length >= 2 &&
    q.options.length <= 6 &&
    q.options.every((o) => typeof o === "string" && o.length > 0) &&
    Array.isArray(q.answer) &&
    q.answer.length >= 1 &&
    q.answer.every((i) => Number.isInteger(i) && i >= 0 && i < q.options.length)
  );
}

// Diagnostic only - names which check(s) validExamQuestion failed, so a
// batch that comes back empty shows *why* in CloudWatch instead of just "0 added".
function examQuestionIssues(q) {
  const issues = [];
  if (!q || typeof q !== "object") return ["not an object"];
  if (!Number.isInteger(q.originalNumber)) issues.push("originalNumber");
  if (typeof q.question !== "string" || q.question.length <= 3) issues.push("question");
  if (typeof q.explanation !== "string") issues.push("explanation");
  if (q.kind === "label" || q.kind === "match") {
    if (
      !Array.isArray(q.parts) ||
      q.parts.length < 2 ||
      q.parts.length > 15 ||
      !q.parts.every(
        (p) => p && typeof p.letter === "string" && p.letter.trim() && typeof p.answer === "string" && p.answer.trim()
      )
    ) {
      issues.push("parts");
    }
    return issues;
  }
  if (
    !Array.isArray(q.options) ||
    q.options.length < 2 ||
    q.options.length > 6 ||
    !q.options.every((o) => typeof o === "string" && o.length > 0)
  ) {
    issues.push("options");
  }
  if (
    !Array.isArray(q.answer) ||
    q.answer.length < 1 ||
    !q.answer.every((i) => Number.isInteger(i) && i >= 0 && i < (q.options?.length || 0))
  ) {
    issues.push("answer");
  }
  return issues;
}

/* ---------- Storage helpers ---------- */

async function queryAll(pk, skPrefix) {
  const items = [];
  let cursor;
  do {
    const res = await ddb.send(
      new QueryCommand({
        TableName: TABLE,
        // DynamoDB rejects an empty-string AttributeValue for a key-schema
        // attribute even inside begins_with(), so an empty prefix means
        // "match every row under this pk" rather than being passed through.
        KeyConditionExpression: skPrefix ? "pk = :pk AND begins_with(sk, :sk)" : "pk = :pk",
        ExpressionAttributeValues: skPrefix ? { ":pk": pk, ":sk": skPrefix } : { ":pk": pk },
        ExclusiveStartKey: cursor,
      })
    );
    items.push(...(res.Items || []));
    cursor = res.LastEvaluatedKey;
  } while (cursor);
  return items;
}

const subjectQuestions = (subjectId) => queryAll(`SUBJECT#${subjectId}`, "Q#");
const subjectSources = (subjectId) => queryAll(`SUBJECT#${subjectId}`, "SRC#");
const subjectScenarios = (subjectId) => queryAll(`SUBJECT#${subjectId}`, "SCENARIO#");

// How recently a student last saw each question in this subject, as
// { questionId: 0-based index of the attempt it appeared in }, newest
// attempt = 0. Attempt rows written before questionIds existed simply
// contribute nothing - missing means "no record", same absent-means-default
// convention as every other optional field here.
async function seenRanks(student, subjectId) {
  const res = await ddb.send(
    new QueryCommand({
      TableName: TABLE,
      KeyConditionExpression: "pk = :pk AND begins_with(sk, :sk)",
      ExpressionAttributeValues: { ":pk": `STUDENT#${student}`, ":sk": `ATTEMPT#${subjectId}#` },
      ScanIndexForward: false,
      Limit: 12,
    })
  );
  const ranks = {};
  (res.Items || []).forEach((attempt, i) => {
    for (const id of attempt.questionIds || []) {
      // Newest wins: the query is newest-first, so only record the first sighting.
      if (!(id in ranks)) ranks[id] = i;
    }
  });
  return ranks;
}

// Thin imports stay out of the exam dropdown - they'd be a 2-question "test".
const MIN_SOURCE = 10;
// A source longer than this is split into sittings of roughly TARGET_SITTING.
const MAX_SITTING = 60;
const TARGET_SITTING = 50;
const GENERATED_LABEL = "Generated";

// Groups approved questions into "sit this exam" blocks. Shared by
// listSubjects (which needs the counts) and getTest (which needs the
// questions) so the two can never disagree about what a block contains.
//
// Order within a source is createdAt, which is import order and therefore
// follows the printed paper. It's also append-only: importing another exam
// later extends the end rather than renumbering, so a block a student is
// halfway through keeps the same contents.
function examBlocks(approved) {
  const groups = new Map();
  for (const q of approved) {
    const label = (q.sourceLabel || "").trim() || GENERATED_LABEL;
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label).push(q);
  }

  const blocks = [];
  for (const [label, qs] of groups) {
    if (qs.length < MIN_SOURCE) continue;
    qs.sort((a, b) => (a.createdAt || "").localeCompare(b.createdAt || "") || a.id.localeCompare(b.id));
    const parts = qs.length > MAX_SITTING ? Math.ceil(qs.length / TARGET_SITTING) : 1;
    const size = Math.ceil(qs.length / parts);
    for (let i = 0; i < parts; i++) {
      const slice = qs.slice(i * size, (i + 1) * size);
      if (!slice.length) continue;
      blocks.push({
        key: parts === 1 ? label : `${label}#${i + 1}`,
        label: parts === 1 ? label : `${label} — part ${i + 1} of ${parts}`,
        count: slice.length,
        questions: slice,
      });
    }
  }
  return blocks.sort((a, b) => a.label.localeCompare(b.label));
}

// Dedups a scenario by exact title match rather than asking Gemini to
// track an id across separate batch calls - a scenario's sub-questions
// commonly span more than one 10-question batch, and each batch only
// knows what it just extracted from the source document, not what an
// earlier call already wrote.
async function resolveScenario(subjectId, title, text, sourceLabel, section) {
  const existing = await subjectScenarios(subjectId);
  const match = existing.find((s) => s.title === title);
  if (match) return match.id;
  const id = uid();
  await ddb.send(
    new PutCommand({
      TableName: TABLE,
      Item: { pk: `SUBJECT#${subjectId}`, sk: `SCENARIO#${id}`, id, title, text, sourceLabel, section },
    })
  );
  return id;
}

/* ---------- Actions ---------- */

const actions = {};

actions.listSubjects = async () => {
  const subjects = await queryAll("CATALOG", "SUBJECT#");
  const withCounts = await Promise.all(
    subjects.map(async (s) => {
      const qs = await subjectQuestions(s.id);
      const approved = qs.filter((q) => q.status === "approved");
      return {
        id: s.id,
        name: s.name,
        approved: approved.length,
        pending: qs.filter((q) => q.status === "pending").length,
        // Free - the questions are already loaded for the counts above.
        sources: examBlocks(approved).map(({ key, label, count }) => ({ key, label, count })),
      };
    })
  );
  return { subjects: withCounts.sort((a, b) => a.name.localeCompare(b.name)), students: STUDENTS };
};

actions.getScores = async ({ student, subjectId }) => {
  const res = await ddb.send(
    new QueryCommand({
      TableName: TABLE,
      KeyConditionExpression: "pk = :pk AND begins_with(sk, :sk)",
      ExpressionAttributeValues: { ":pk": `STUDENT#${student}`, ":sk": `ATTEMPT#${subjectId}#` },
      ScanIndexForward: false,
      Limit: 5,
    })
  );
  const attempts = (res.Items || [])
    .map((a) => ({ takenAt: a.takenAt, correct: a.correct, total: a.total }))
    .reverse();
  return { attempts };
};

// Two modes. Without examKey it's the random practice test: `length`
// questions drawn least-recently-seen first, so a student walks the whole
// bank before anything comes round again. With examKey it's one sitting of
// a specific imported paper - every question in that block, in printed
// order, no repeat-avoidance (sitting the same paper twice is the point).
actions.getTest = async ({ subjectId, length = 30, student, examKey }) => {
  const all = await subjectQuestions(subjectId);
  const approved = all.filter((q) => q.status === "approved");

  const block = examKey ? examBlocks(approved).find((b) => b.key === examKey) : null;
  let picked;
  if (block) {
    picked = block.questions;
  } else {
    // student is optional - getTest stays callable without it, it just
    // falls back to the memoryless uniform draw.
    const ranks = student ? await seenRanks(student, subjectId) : {};
    const rankOf = (q) => (q.id in ranks ? ranks[q.id] : -1); // -1 = never served
    // sort() is stable in V8, so the shuffle survives inside each tier:
    // never-seen first, then longest-ago-seen first.
    const pool = shuffle(approved).sort((a, b) => {
      const ra = rankOf(a);
      const rb = rankOf(b);
      if (ra === rb) return 0;
      if (ra === -1) return -1;
      if (rb === -1) return 1;
      return rb - ra;
    });
    // Draw from twice what's needed so a fully-cycled bank doesn't harden
    // into serving the identical oldest 30 every time.
    picked = shuffle(pool.slice(0, Math.min(length * 2, pool.length))).slice(
      0,
      Math.min(length, approved.length)
    );
  }
  // Answers and explanations are withheld until the test is submitted.
  const questions = picked.map((q) =>
    q.kind === "label" || q.kind === "match"
      ? {
          id: q.id,
          kind: q.kind,
          question: q.question,
          topic: q.topic || "",
          hasImage: q.hasImage === true,
          scenarioId: q.scenarioId,
          letters: q.parts.map((p) => p.letter),
          bank: shuffle(q.parts.map((p) => p.answer)),
        }
      : {
          id: q.id,
          question: q.question,
          topic: q.topic || "",
          options: shuffle(q.options),
          multiSelect: q.multiSelect === true,
          hasImage: q.hasImage === true,
          scenarioId: q.scenarioId,
        }
  );
  return { questions, bankSize: approved.length, examLabel: block ? block.label : null };
};

function correctTexts(q) {
  const idx = Array.isArray(q.answer) ? q.answer : [q.answer];
  return idx.map((i) => q.options[i]);
}

function isCorrect(q, chosen) {
  const correct = correctTexts(q).slice().sort();
  if (q.multiSelect === true) {
    const picked = (Array.isArray(chosen) ? chosen : []).slice().sort();
    return correct.length === picked.length && correct.every((t, i) => t === picked[i]);
  }
  return chosen === correct[0];
}

// Partial credit, one part at a time - shared by "label" (diagram blanks)
// and "match" (term/definition pairs), which store answers identically.
// A near-miss on an 8-part question shouldn't score the same as a total
// miss the way all-or-nothing multi-select does.
function labelResult(q, chosen) {
  const chosenMap = chosen && typeof chosen === "object" ? chosen : {};
  const rightCount = q.parts.filter((p) => chosenMap[p.letter] === p.answer).length;
  return {
    chosen: chosenMap,
    correctAnswer: Object.fromEntries(q.parts.map((p) => [p.letter, p.answer])),
    rightCount,
    partCount: q.parts.length,
    score: rightCount / q.parts.length,
    isCorrect: rightCount === q.parts.length,
  };
}

actions.submitTest = async ({ student, subjectId, responses }) => {
  if (!STUDENTS.includes(student)) return { error: "Unknown student" };
  const all = await subjectQuestions(subjectId);
  const byId = Object.fromEntries(all.map((q) => [q.id, q]));

  const results = responses.map((r) => {
    const q = byId[r.id];
    if (!q) return null;
    if (q.kind === "label" || q.kind === "match") {
      return {
        id: q.id,
        question: q.question,
        topic: q.topic || "",
        kind: q.kind,
        explanation: q.explanation,
        hasImage: q.hasImage === true,
        scenarioId: q.scenarioId,
        ...labelResult(q, r.chosen),
      };
    }
    const correct = correctTexts(q);
    const correctlyAnswered = isCorrect(q, r.chosen);
    return {
      id: q.id,
      question: q.question,
      topic: q.topic || "",
      chosen: r.chosen ?? null,
      correctAnswer: q.multiSelect === true ? correct : correct[0],
      isCorrect: correctlyAnswered,
      score: correctlyAnswered ? 1 : 0,
      explanation: q.explanation,
      hasImage: q.hasImage === true,
      scenarioId: q.scenarioId,
    };
  }).filter(Boolean);

  // Rounded once here so every downstream reader (ScorePlot, ScoreBoard,
  // the results header) can keep treating `correct` as a plain number -
  // no display code needs to know partial-credit questions exist.
  const correct = Math.round(results.reduce((sum, r) => sum + r.score, 0) * 10) / 10;
  const takenAt = new Date().toISOString();

  await ddb.send(
    new PutCommand({
      TableName: TABLE,
      Item: {
        pk: `STUDENT#${student}`,
        sk: `ATTEMPT#${subjectId}#${takenAt}`,
        takenAt,
        subjectId,
        correct,
        total: results.length,
        // What getTest reads back to avoid serving the same questions again.
        // getScores/allScores project explicit fields, so this doesn't reach
        // the score plot or the coach dashboard.
        questionIds: results.map((r) => r.id),
      },
    })
  );

  return { correct, total: results.length, takenAt, results };
};

/* ---------- Coach actions (passcode required) ---------- */

actions.addSubject = async ({ name }) => {
  const id = uid();
  await ddb.send(
    new PutCommand({ TableName: TABLE, Item: { pk: "CATALOG", sk: `SUBJECT#${id}`, id, name } })
  );
  return { id, name };
};

actions.deleteSubject = async ({ subjectId }) => {
  const rows = await queryAll(`SUBJECT#${subjectId}`, "");
  for (const row of rows) {
    await ddb.send(new DeleteCommand({ TableName: TABLE, Key: { pk: row.pk, sk: row.sk } }));
  }
  await ddb.send(
    new DeleteCommand({ TableName: TABLE, Key: { pk: "CATALOG", sk: `SUBJECT#${subjectId}` } })
  );
  return { deleted: true };
};

// Condense an uploaded file into a study outline. The file itself is never
// stored - the outline is what later question generation draws from.
actions.addSource = async ({ subjectId, subjectName, file }) => {
  const filePart =
    file.kind === "pdf"
      ? { inlineData: { mimeType: "application/pdf", data: file.data } }
      : file.kind === "image"
      ? { inlineData: { mimeType: file.mediaType, data: file.data } }
      : { text: `File: ${file.name}\n\n${file.data.slice(0, 60000)}` };

  const outline = await gemini({
    systemInstruction:
      "You condense study material into dense, factual outlines for building science competition question banks.",
    parts: [
      filePart,
      {
        text: `This is study material for the Science Olympiad Division B event "${subjectName}" (grades 6-9).

Write a condensed outline of everything testable in it. Use short bullets. Include the specific details a question could be written from: terms and their definitions, classifications, processes and their steps, named structures, formulas, numbers, causes and effects, and comparisons between similar things.

Do not write general headings like "Chapter 2 covers weather" - write the actual content, e.g. "A cold front is where cold air displaces warm air; steep slope, cumulonimbus clouds, brief heavy precipitation."

If the material contains nothing testable, reply with exactly: NO_CONTENT`,
      },
    ],
  });

  if (outline.trim() === "NO_CONTENT") {
    return { error: `Nothing testable found in ${file.name}. If it is a scan, check that the text is legible.` };
  }

  const id = uid();
  await ddb.send(
    new PutCommand({
      TableName: TABLE,
      Item: {
        pk: `SUBJECT#${subjectId}`,
        sk: `SRC#${id}`,
        id,
        fileName: file.name,
        outline,
        addedAt: new Date().toISOString(),
      },
    })
  );
  return { id, fileName: file.name, outlineLength: outline.length };
};

actions.listSources = async ({ subjectId }) => {
  const sources = await subjectSources(subjectId);
  return {
    sources: sources.map((s) => ({
      id: s.id,
      fileName: s.fileName,
      addedAt: s.addedAt,
      preview: s.outline.slice(0, 300),
    })),
  };
};

actions.deleteSource = async ({ subjectId, sourceId }) => {
  await ddb.send(
    new DeleteCommand({ TableName: TABLE, Key: { pk: `SUBJECT#${subjectId}`, sk: `SRC#${sourceId}` } })
  );
  return { deleted: true };
};

// Writes one batch. The frontend calls this repeatedly to build up a bank,
// so a slow model response never times out the whole job.
actions.generateBatch = async ({ subjectId, subjectName, count = 5 }) => {
  const sources = await subjectSources(subjectId);
  if (!sources.length) return { error: "Upload at least one file for this subject first." };

  const existing = await subjectQuestions(subjectId);
  const stems = existing.slice(-60).map((q) => q.question.slice(0, 70));
  const outlines = sources.map((s) => `--- from ${s.fileName} ---\n${s.outline}`).join("\n\n");

  const raw = await gemini({
    systemInstruction:
      "You write multiple-choice science questions for middle school competition. You are precise about facts and never mark a wrong option as correct.",
    schema: QUESTION_SCHEMA,
    parts: [
      {
        text: `Write exactly ${count} multiple-choice questions for the Science Olympiad Division B event "${subjectName}", aimed at grades 6-9.

Base them strictly on this study material:

${outlines.slice(0, 200000)}

Rules:
- Exactly four options, exactly one of which is defensibly correct. The other three must be clearly wrong to someone who knows the material, but plausible to someone who doesn't.
- "answer" is the zero-based index of the correct option.
- Test understanding and application, not just vocabulary recall. Vary the format: identification, cause and effect, comparison, interpreting a described scenario.
- Never use "all of the above", "none of the above", or options that overlap in meaning.
- Keep each question answerable from the material above.
- The explanation is one or two sentences on why the answer is right.
- The topic is a 2-4 word label.
${stems.length ? `\nDo not repeat these existing questions:\n${stems.join("\n")}` : ""}`,
      },
    ],
  });

  const parsed = parseQuestionArray(raw).filter(validQuestion);
  if (!parsed.length) return { error: "The model returned no usable questions. Try again." };

  for (const q of parsed) {
    const id = uid();
    await ddb.send(
      new PutCommand({
        TableName: TABLE,
        Item: {
          pk: `SUBJECT#${subjectId}`,
          sk: `Q#${id}`,
          id,
          question: q.question,
          options: q.options,
          answer: q.answer,
          explanation: q.explanation,
          topic: q.topic || "",
          status: "pending",
          createdAt: new Date().toISOString(),
        },
      })
    );
  }
  return { added: parsed.length };
};

// Extracts up to 10 not-yet-seen questions from an exam PDF (plus its answer
// key, if separate) and writes them to the review queue. Driven by dedup
// rather than a numeric range: exams commonly restart question numbering
// inside each named section (three different questions can all be printed
// as "Q11"), so "questions 11-20" doesn't correspond to any fixed slice of
// content and can pull mismatched or duplicate-numbered items from
// different sections into one batch. The frontend calls this repeatedly
// until it sees two zero-added calls in a row (or a safety cap trips), same
// batching-for-resilience reason as generateBatch: a slow or truncated
// response only loses one batch, not the whole import.
actions.importExamBatch = async ({ subjectId, subjectName, sourceLabel, testFile, keyFile }) => {
  // "text" comes from the coach's cheaper client-side extraction path
  // (pdfjs-dist in the browser) instead of the full PDF as vision input -
  // far fewer tokens, but Gemini can no longer see color/bold-only answer
  // markings or any diagram at all.
  const partFor = (file) =>
    file.kind === "text"
      ? { text: `--- ${file.name} (extracted text) ---\n${file.data}` }
      : { inlineData: { mimeType: "application/pdf", data: file.data } };
  const parts = [partFor(testFile)];
  if (keyFile) parts.push(partFor(keyFile));
  const usingText = testFile.kind === "text" || keyFile?.kind === "text";

  const existing = await subjectQuestions(subjectId);
  const stems = existing.slice(-100).map((q) => q.question.slice(0, 70));

  parts.push({
    text: `The first ${usingText ? "document" : "PDF"} is a Science Olympiad Division B "${subjectName}" exam${
      keyFile ? `; the second ${usingText ? "document" : "PDF"} is its answer key` : " with its answer key included"
    }.

Extract up to 10 questions from the test, VERBATIM where the source is already
multiple-choice or true/false - exact wording, exact option text. Do not rephrase,
simplify, or renumber those.

Rules:
- Some practice papers cover Division B and Division C together (a common combined
  format), with no explicit per-question labeling. Division B is grades 6-9; Division C
  is grades 9-12 and covers the same event names in more depth. Include a question if
  it's Division B level OR overlaps both divisions - when in doubt, keep it. Skip a
  question only if it's clearly Division-C-specific: it requires math beyond basic
  algebra/ratios (calculus, logarithms, trigonometric identities, regression/ANOVA-level
  statistics), or assumes coursework a middle schooler wouldn't have (e.g. organic
  chemistry mechanisms, AC circuit theory/impedance, advanced pharmacokinetics). Being
  the hardest question on the page is not by itself a reason to skip it - only skip
  genuinely Division-C-only content, silently, the same way hands-on tasks are skipped.
- "originalNumber" is the question's number as printed in the exam.
- "section" is the named section/part this question is printed under (e.g. "Nervous
  System"). Empty string "" if the exam has no named sections. Question numbering
  commonly restarts at 1 in each section - always report the section so same-numbered
  questions from different sections aren't confused with each other.
- "answer" is the zero-based index/indices of the correct option(s), read from the
  answer key${
    usingText
      ? `. Note: this is plain extracted text, not the original PDF - a color- or
  bold-only marking with no textual indicator (like an explicit answer letter or
  "Answer: X" line) won't survive extraction. Make your best-supported reading from
  what text is present; the coach reviews every answer before it's used`
      : `, including any visual marking (color, bold, circling) - you can see the PDF
  directly, so use that rather than guessing from the question text alone`
  }. Set "multiSelect": true for "select all that apply" style questions (even if only
  one option in this particular question happens to be correct); false otherwise.
- Options can be 2 to 6 items - true/false questions have 2, "select all" questions can
  have up to 6.
- If the source question is short-answer, fill-in-the-blank, a calculation, or asks the
  student to explain/describe something (i.e. not already multiple-choice or true/false),
  read the correct answer from the key if one exists. If there is no key at all, compute
  the correct answer yourself from the data given in the question (or its scenario, if
  it has one) and show the key steps in "explanation" so the coach can verify the
  arithmetic before approving - this is inherently higher-risk than reading a stated
  answer, so be precise. Either way, write 3 plausible but definitely-wrong options
  alongside the correct one to turn it into a normal 4-option multiple-choice question.
  Keep the question stem's scientific content faithful to the original even if you have
  to rephrase it slightly to read naturally as an MCQ stem. Set "synthesized": true for
  these. Leave "synthesized": false for anything extracted verbatim, including
  true/false.
- If several consecutive questions share an introductory scenario, passage, or table
  (often under a heading like "Scenario: ..."), set "scenarioTitle" to that heading (or a
  short descriptive title if there's no heading) and "scenarioText" to the full shared
  passage, reproduced as readable plain text - include any table as a simple aligned list
  of rows, not literal PDF layout. Repeat the exact same "scenarioTitle" and
  "scenarioText" on every question in this batch that depends on it, verbatim, so they
  can be recognized as belonging together. Leave both empty for questions with no shared
  context.
- "kind" is "mcq" for an ordinary or true/false multiple-choice question (including a
  synthesized one), "label" for a multi-blank diagram-labeling question (e.g. "(a-f)
  label the parts of this diagram"), or "match" for a matching exercise (e.g. "write the
  corresponding letter of the term in the blank" with a term list and a separate
  definition list). For "label" questions, read each letter's correct term from the key
  or diagram legend and list them in "parts" as {letter, answer} pairs, one per blank -
  leave "options", "answer", and "multiSelect" unset for these, and don't try to force
  the blanks into a single multiple-choice question. If a labeling question also has its
  own separate single-answer sub-question riding along (e.g. "(a-f) label this diagram...
  g. what type of structure is labelled 'B'?"), extract that sub-question as its own
  separate "mcq" item in addition to the "label" item for the blanks - both refer to the
  same diagram, so both need "needsImage": true.
- For "match" questions, treat the whole matching set (all the terms plus their
  definitions/answers) as ONE question item, not one item per term. Set "question" to a
  short instruction like "Match each term to its definition." List every term with its
  correct match in "parts" as {letter, answer} pairs - "letter" holds the printed term
  itself (not a diagram letter) and "answer" holds the matching definition/value, read
  from whatever answer key or lettered reference list accompanies the exercise. Leave
  "options", "answer" (top-level), "multiSelect", and "needsImage" unset/false for these -
  a matching exercise is text-only, never a diagram.
- Skip breadboard, hands-on, or physical-construction tasks entirely, and skip any
  question that asks the student to draw, sketch, or plot something (e.g. "draw the
  epicurve on your answer sheet") - none of these fit a written, automatically-graded
  practice test.
- A diagram is never a reason to leave a question out. Whenever a question depends on a
  diagram or figure of any kind - a circuit schematic, a Punnett square, a pedigree
  chart, an anatomical diagram, anything - copy the question stem and option text exactly
  as printed, read the correct answer from the key the same way, and always set
  "needsImage": true, even if the diagram looks simple enough to describe in words.
  Precisely describing which component connects to which node is exactly the kind of
  detail that's easy to get subtly wrong in prose, and the coach would rather attach the
  real image than trust a paraphrase. Do not silently drop a question because of its
  diagram - flag it instead.${
    usingText
      ? ` You cannot see any diagrams or figures in this extracted text - if a question
  references one ("see the diagram below", a lettered labeling question, etc.), set
  "needsImage": true for the same reason.`
      : ""
  }
- The topic is a 2-4 word label.
- Stop at 10 questions, or fewer if the document has fewer left to give you.
${stems.length ? `\nSkip any question that substantially duplicates one of these already in the bank, even if reworded - move on to different content instead:\n${stems.join("\n")}` : ""}`,
  });

  const raw = await gemini({
    systemInstruction:
      "You extract questions verbatim from Science Olympiad exam documents for a review-before-use question bank. You never invent or alter question content except for writing wrong multiple-choice options when a source question needs them, and you are precise about reading the correct answer from the key.",
    schema: EXAM_QUESTION_SCHEMA,
    parts,
  });

  const parsedRaw = parseQuestionArray(raw);
  const parsed = parsedRaw.filter(validExamQuestion);
  console.log(`importExamBatch: Gemini returned ${parsedRaw.length} item(s), ${parsed.length} passed validation`);
  if (parsedRaw.length === 0) {
    console.log(`importExamBatch: raw response head: ${raw.slice(0, 500)}`);
  }
  for (const q of parsedRaw) {
    const issues = examQuestionIssues(q);
    if (issues.length) {
      console.log(`importExamBatch: rejected originalNumber=${q?.originalNumber} issues=${issues.join(",")}`);
    }
  }

  // Cached within this batch so N sibling questions sharing one scenario
  // title only trigger one lookup/create, not N.
  const scenarioIdsByTitle = new Map();

  for (const q of parsed) {
    const id = uid();
    const kind = q.kind === "label" ? "label" : q.kind === "match" ? "match" : "mcq";
    const isPartsBased = kind === "label" || kind === "match";
    const item = {
      pk: `SUBJECT#${subjectId}`,
      sk: `Q#${id}`,
      id,
      kind,
      question: q.question,
      // A labeling question is definitionally about the diagram - forced
      // true here regardless of what Gemini reported. A matching exercise
      // is text-only and never needs one.
      needsImage: kind === "label" ? true : kind === "match" ? false : q.needsImage === true,
      synthesized: isPartsBased ? false : q.synthesized === true,
      explanation: q.explanation,
      topic: q.topic || "",
      status: "pending",
      sourceLabel,
      section: q.section || "",
      originalNumber: q.originalNumber,
      createdAt: new Date().toISOString(),
    };
    if (isPartsBased) {
      item.parts = q.parts.map((p) => ({ letter: p.letter, answer: p.answer }));
    } else {
      const multiSelect = q.multiSelect === true;
      item.options = q.options;
      item.answer = multiSelect ? q.answer : q.answer[0];
      item.multiSelect = multiSelect;
    }
    if (q.scenarioTitle) {
      if (!scenarioIdsByTitle.has(q.scenarioTitle)) {
        scenarioIdsByTitle.set(
          q.scenarioTitle,
          await resolveScenario(subjectId, q.scenarioTitle, q.scenarioText || "", sourceLabel, q.section || "")
        );
      }
      item.scenarioId = scenarioIdsByTitle.get(q.scenarioTitle);
    }
    await ddb.send(new PutCommand({ TableName: TABLE, Item: item }));
  }
  return { added: parsed.length };
};

actions.listQuestions = async ({ subjectId, status }) => {
  const all = await subjectQuestions(subjectId);
  const filtered = status ? all.filter((q) => q.status === status) : all;
  return {
    questions: filtered.map((q) => ({
      id: q.id,
      kind: q.kind || "mcq",
      question: q.question,
      options: q.options,
      answer: q.answer,
      parts: q.parts,
      explanation: q.explanation,
      topic: q.topic,
      status: q.status,
      multiSelect: q.multiSelect === true,
      needsImage: q.needsImage === true,
      hasImage: q.hasImage === true,
      synthesized: q.synthesized === true,
      sourceLabel: q.sourceLabel,
      section: q.section || "",
      originalNumber: q.originalNumber,
      scenarioId: q.scenarioId,
    })),
  };
};

actions.updateQuestion = async ({ subjectId, questionId, patch }) => {
  if (patch.multiSelect === true && (!Array.isArray(patch.answer) || patch.answer.length === 0)) {
    return { error: "A multi-select question needs at least one correct answer." };
  }
  if (patch.status === "approved") {
    const current = await ddb.send(
      new GetCommand({ TableName: TABLE, Key: { pk: `SUBJECT#${subjectId}`, sk: `Q#${questionId}` } })
    );
    const item = current.Item || {};
    if (item.needsImage === true && item.hasImage !== true) {
      return { error: "Attach an image before approving this question." };
    }
    const kind = item.kind || "mcq";
    if (kind === "label" || kind === "match") {
      const parts = patch.parts !== undefined ? patch.parts : item.parts;
      const partsOk =
        Array.isArray(parts) &&
        parts.length >= 2 &&
        parts.every((p) => p && String(p.letter || "").trim() && String(p.answer || "").trim());
      if (!partsOk) {
        return { error: "Every part needs both a prompt and a correct answer before this can be approved." };
      }
    }
  }
  const fields = [
    "question",
    "options",
    "answer",
    "explanation",
    "topic",
    "status",
    "multiSelect",
    "parts",
  ].filter((f) => patch[f] !== undefined);
  if (!fields.length) return { updated: false };
  await ddb.send(
    new UpdateCommand({
      TableName: TABLE,
      Key: { pk: `SUBJECT#${subjectId}`, sk: `Q#${questionId}` },
      UpdateExpression: "SET " + fields.map((f, i) => `#f${i} = :v${i}`).join(", "),
      ExpressionAttributeNames: Object.fromEntries(fields.map((f, i) => [`#f${i}`, f])),
      ExpressionAttributeValues: Object.fromEntries(fields.map((f, i) => [`:v${i}`, patch[f]])),
    })
  );
  return { updated: true };
};

// Two questions count as duplicates when their text matches once casing and
// punctuation are stripped - the failure mode actually seen is verbatim
// re-extraction, not paraphrase, so an exact-ish match is the right net.
const dupKey = (text) => String(text || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

// Groups a subject's questions by identical wording. The earliest-imported
// copy is kept; the rest are proposed for deletion. A group where any copy
// carries an image is never "safe": the same stem against a different diagram
// is a genuinely different question (see Standing decisions in CLAUDE.md).
function duplicateGroups(questions) {
  const byText = new Map();
  for (const q of questions) {
    const k = dupKey(q.question);
    if (!byText.has(k)) byText.set(k, []);
    byText.get(k).push(q);
  }

  const groups = [];
  for (const copies of byText.values()) {
    if (copies.length < 2) continue;
    copies.sort((a, b) => (a.createdAt || "").localeCompare(b.createdAt || "") || a.id.localeCompare(b.id));
    const hasImage = copies.some((q) => q.needsImage === true || q.hasImage === true);
    const answers = new Set(copies.map((q) => describeAnswer(q)));
    groups.push({
      safe: !hasImage,
      reason: hasImage ? "One of these carries a diagram — compare the images before deleting." : null,
      // Worth surfacing loudly: identical question, different answer key means
      // one of them is teaching a wrong fact.
      answersDiffer: answers.size > 1,
      copies: copies.map((q, i) => ({
        id: q.id,
        question: q.question,
        answer: describeAnswer(q),
        sourceLabel: q.sourceLabel || "",
        section: q.section || "",
        originalNumber: q.originalNumber,
        createdAt: q.createdAt,
        hasImage: q.hasImage === true,
        needsImage: q.needsImage === true,
        keep: i === 0,
      })),
    });
  }
  return groups;
}

// Readable correct answer for either question shape, for the coach's eyes only.
function describeAnswer(q) {
  if (q.kind === "label" || q.kind === "match") {
    return (q.parts || []).map((p) => `${p.letter}=${p.answer}`).join(" | ");
  }
  if (!Array.isArray(q.options) || q.answer === undefined) return "";
  return correctTexts(q).join(" + ");
}

actions.findDuplicates = async ({ subjectId }) => {
  const all = await subjectQuestions(subjectId);
  const groups = duplicateGroups(all);
  const safeCount = groups.filter((g) => g.safe).reduce((n, g) => n + g.copies.length - 1, 0);
  return { groups, safeCount, scanned: all.length };
};

// Deletes only ids the server itself just classified as a safe duplicate, so a
// stale or buggy client can never talk this into removing an arbitrary question.
actions.deleteDuplicates = async ({ subjectId, questionIds }) => {
  const ids = Array.isArray(questionIds) ? questionIds : [];
  if (!ids.length) return { deleted: 0, skipped: 0 };

  const all = await subjectQuestions(subjectId);
  const deletable = new Set();
  for (const g of duplicateGroups(all)) {
    if (!g.safe) continue;
    for (const c of g.copies) if (!c.keep) deletable.add(c.id);
  }

  let deleted = 0;
  const skipped = [];
  for (const id of ids) {
    if (!deletable.has(id)) {
      skipped.push(id);
      continue;
    }
    await ddb.send(
      new DeleteCommand({ TableName: TABLE, Key: { pk: `SUBJECT#${subjectId}`, sk: `Q#${id}` } })
    );
    deleted++;
  }
  return { deleted, skipped: skipped.length };
};

actions.deleteQuestion = async ({ subjectId, questionId }) => {
  await ddb.send(
    new DeleteCommand({ TableName: TABLE, Key: { pk: `SUBJECT#${subjectId}`, sk: `Q#${questionId}` } })
  );
  await ddb.send(
    new DeleteCommand({ TableName: TABLE, Key: { pk: `SUBJECT#${subjectId}`, sk: `IMAGE#${questionId}` } })
  );
  return { deleted: true };
};

// One image per question, keyed off the question's own id - no separate
// id/pointer to track, and a replacement attach is just an overwrite.
actions.attachImage = async ({ subjectId, questionId, mediaType, data }) => {
  await ddb.send(
    new PutCommand({
      TableName: TABLE,
      Item: { pk: `SUBJECT#${subjectId}`, sk: `IMAGE#${questionId}`, mediaType, data },
    })
  );
  await ddb.send(
    new UpdateCommand({
      TableName: TABLE,
      Key: { pk: `SUBJECT#${subjectId}`, sk: `Q#${questionId}` },
      UpdateExpression: "SET hasImage = :v",
      ExpressionAttributeValues: { ":v": true },
    })
  );
  return { attached: true };
};

actions.removeImage = async ({ subjectId, questionId }) => {
  await ddb.send(
    new DeleteCommand({ TableName: TABLE, Key: { pk: `SUBJECT#${subjectId}`, sk: `IMAGE#${questionId}` } })
  );
  await ddb.send(
    new UpdateCommand({
      TableName: TABLE,
      Key: { pk: `SUBJECT#${subjectId}`, sk: `Q#${questionId}` },
      UpdateExpression: "REMOVE hasImage",
    })
  );
  return { removed: true };
};

// Public (no coach pin) - students need this mid-test, same trust level as getTest.
actions.getImage = async ({ subjectId, questionId }) => {
  const res = await ddb.send(
    new GetCommand({ TableName: TABLE, Key: { pk: `SUBJECT#${subjectId}`, sk: `IMAGE#${questionId}` } })
  );
  if (!res.Item) return { error: "No image found." };
  return { mediaType: res.Item.mediaType, data: res.Item.data };
};

// Public (no coach pin) - same trust level as getImage/getTest.
actions.getScenario = async ({ subjectId, scenarioId }) => {
  const res = await ddb.send(
    new GetCommand({ TableName: TABLE, Key: { pk: `SUBJECT#${subjectId}`, sk: `SCENARIO#${scenarioId}` } })
  );
  if (!res.Item) return { error: "No scenario found." };
  return { title: res.Item.title, text: res.Item.text };
};

actions.clearAttempts = async ({ subjectId, student }) => {
  if (!STUDENTS.includes(student)) return { error: "Unknown student" };
  const rows = await queryAll(`STUDENT#${student}`, `ATTEMPT#${subjectId}#`);
  for (const row of rows) {
    await ddb.send(new DeleteCommand({ TableName: TABLE, Key: { pk: row.pk, sk: row.sk } }));
  }
  return { cleared: rows.length };
};

actions.allScores = async () => {
  const out = {};
  for (const student of STUDENTS) {
    const res = await ddb.send(
      new QueryCommand({
        TableName: TABLE,
        KeyConditionExpression: "pk = :pk AND begins_with(sk, :sk)",
        ExpressionAttributeValues: { ":pk": `STUDENT#${student}`, ":sk": "ATTEMPT#" },
        ScanIndexForward: false,
        Limit: 40,
      })
    );
    out[student] = (res.Items || []).map((a) => ({
      subjectId: a.subjectId,
      takenAt: a.takenAt,
      correct: a.correct,
      total: a.total,
    }));
  }
  return { scores: out };
};

const COACH_ONLY = new Set([
  "addSubject",
  "deleteSubject",
  "addSource",
  "listSources",
  "deleteSource",
  "generateBatch",
  "importExamBatch",
  "listQuestions",
  "updateQuestion",
  "deleteQuestion",
  "findDuplicates",
  "deleteDuplicates",
  "attachImage",
  "removeImage",
  "allScores",
  "clearAttempts",
]);

export const handler = async (event) => {
  const method = event.requestContext?.http?.method;
  if (method !== "POST") return bad(405, "Use POST");

  let body;
  try {
    body = JSON.parse(event.body || "{}");
  } catch {
    return bad(400, "Body was not valid JSON");
  }

  const { action, pin, ...args } = body;
  const fn = actions[action];
  if (!fn) return bad(404, `Unknown action: ${action}`);
  if (COACH_ONLY.has(action) && pin !== COACH_PIN) return bad(403, "Wrong coach passcode");

  try {
    return ok(await fn(args));
  } catch (err) {
    console.error(action, err);
    return bad(500, err.message || "Something went wrong");
  }
};
