import { useEffect, useState } from "react";
import { call } from "./api.js";

const LETTERS = ["A", "B", "C", "D", "E", "F"];
export const TEST_LENGTH = 30;

function formatAnswer(x) {
  if (Array.isArray(x)) return x.join(", ");
  if (x && typeof x === "object") {
    // Short keys are diagram letters (uppercase for a tag look); longer
    // keys are matching-exercise terms, which read better left as-is.
    return Object.entries(x)
      .map(([k, v]) => `${k.length <= 2 ? k.toUpperCase() : k}: ${v}`)
      .join(", ");
  }
  return x ?? "";
}

export default function Test({ student, subject, examKey, onDone }) {
  const [stage, setStage] = useState("loading");
  // Set from the server's reply when examKey named a real exam block.
  const [examLabel, setExamLabel] = useState(null);
  const [questions, setQuestions] = useState([]);
  const [answers, setAnswers] = useState({});
  const [at, setAt] = useState(0);
  const [result, setResult] = useState(null);
  const [showAll, setShowAll] = useState(false);
  const [error, setError] = useState("");
  // Keyed by question id, so revisiting a question via Back/Next doesn't
  // re-fetch. Images are stored as separate DynamoDB records and pulled
  // lazily per question rather than bundled into getTest/submitTest.
  const [imageCache, setImageCache] = useState({});
  // Keyed by scenarioId (not question id) - several sibling questions can
  // share one scenario, and this naturally dedups the fetch across them.
  const [scenarioCache, setScenarioCache] = useState({});

  useEffect(() => {
    let cancelled = false;
    // `student` lets the server skip questions this student saw recently;
    // `examKey` overrides the draw entirely with one full exam.
    call("getTest", { subjectId: subject.id, length: TEST_LENGTH, student, examKey })
      .then((d) => {
        if (cancelled) return;
        setQuestions(d.questions);
        setExamLabel(d.examLabel || null);
        setStage("taking");
      })
      .catch((e) => !cancelled && setError(e.message));
    return () => {
      cancelled = true;
    };
  }, [subject.id, student, examKey]);

  useEffect(() => {
    const q = questions[at];
    if (!q || !q.hasImage || imageCache[q.id]) return;
    let cancelled = false;
    call("getImage", { subjectId: subject.id, questionId: q.id }).then((res) => {
      if (!cancelled && res.data) {
        setImageCache((c) => ({ ...c, [q.id]: `data:${res.mediaType};base64,${res.data}` }));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [at, questions, subject.id, imageCache]);

  useEffect(() => {
    const q = questions[at];
    if (!q || !q.scenarioId || scenarioCache[q.scenarioId]) return;
    let cancelled = false;
    call("getScenario", { subjectId: subject.id, scenarioId: q.scenarioId }).then((res) => {
      if (!cancelled && res.text) {
        setScenarioCache((c) => ({ ...c, [q.scenarioId]: res }));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [at, questions, subject.id, scenarioCache]);

  useEffect(() => {
    if (!result) return;
    const toFetchScenarios = [
      ...new Set(result.results.filter((r) => r.scenarioId && !scenarioCache[r.scenarioId]).map((r) => r.scenarioId)),
    ];
    if (!toFetchScenarios.length) return;
    let cancelled = false;
    Promise.all(
      toFetchScenarios.map((id) => call("getScenario", { subjectId: subject.id, scenarioId: id }).then((res) => [id, res]))
    ).then((pairs) => {
      if (cancelled) return;
      setScenarioCache((c) => {
        const next = { ...c };
        for (const [id, res] of pairs) if (res.text) next[id] = res;
        return next;
      });
    });
    return () => {
      cancelled = true;
    };
  }, [result, subject.id, scenarioCache]);

  useEffect(() => {
    if (!result) return;
    const toFetch = result.results.filter((r) => r.hasImage && !imageCache[r.id]);
    if (!toFetch.length) return;
    let cancelled = false;
    Promise.all(
      toFetch.map((r) =>
        call("getImage", { subjectId: subject.id, questionId: r.id }).then((res) => [r.id, res])
      )
    ).then((pairs) => {
      if (cancelled) return;
      setImageCache((c) => {
        const next = { ...c };
        for (const [id, res] of pairs) if (res.data) next[id] = `data:${res.mediaType};base64,${res.data}`;
        return next;
      });
    });
    return () => {
      cancelled = true;
    };
  }, [result, subject.id, imageCache]);

  function pickOption(q, opt) {
    if (q.multiSelect) {
      const current = Array.isArray(answers[q.id]) ? answers[q.id] : [];
      const next = current.includes(opt) ? current.filter((o) => o !== opt) : [...current, opt];
      const updated = { ...answers };
      if (next.length) updated[q.id] = next;
      else delete updated[q.id];
      setAnswers(updated);
    } else {
      setAnswers({ ...answers, [q.id]: opt });
    }
  }

  function pickLabel(q, letter, value) {
    const current = { ...(answers[q.id] || {}) };
    if (value) current[letter] = value;
    else delete current[letter];
    const updated = { ...answers };
    if (Object.keys(current).length) updated[q.id] = current;
    else delete updated[q.id];
    setAnswers(updated);
  }

  async function finish() {
    const unanswered = questions.length - Object.keys(answers).length;
    if (unanswered > 0) {
      const ok = window.confirm(
        `${unanswered} question${unanswered === 1 ? "" : "s"} still blank. Hand it in anyway?`
      );
      if (!ok) return;
    }
    setStage("grading");
    try {
      const responses = questions.map((q) => ({ id: q.id, chosen: answers[q.id] ?? null }));
      const r = await call("submitTest", { student, subjectId: subject.id, responses });
      setResult(r);
      setStage("done");
    } catch (e) {
      setError(e.message);
      setStage("taking");
    }
  }

  if (error) {
    return (
      <>
        <div className="error">{error}</div>
        <button className="btn btn-quiet" onClick={onDone}>
          Back to subjects
        </button>
      </>
    );
  }

  if (stage === "loading") return <p className="progress-note">Pulling questions…</p>;
  if (stage === "grading") return <p className="progress-note">Marking your answers…</p>;

  /* ---------- results ---------- */

  if (stage === "done") {
    const pct = Math.round((result.correct / result.total) * 100);
    const shown = showAll ? result.results : result.results.filter((r) => !r.isCorrect);
    return (
      <>
        <div className="panel">
          <div className="eyebrow">{subject.name}</div>
          <div className="spread">
            <div>
              <div className="score-big">{pct}%</div>
              <div className="score-of">
                {result.correct} of {result.total} correct
              </div>
            </div>
            <button className="btn" onClick={onDone}>
              Back to subjects
            </button>
          </div>
        </div>

        <div className="panel">
          <div className="spread">
            <h2 className="panel-title">{showAll ? "Every question" : "What you missed"}</h2>
            <button className="btn btn-quiet btn-sm" onClick={() => setShowAll(!showAll)}>
              {showAll ? "Just the misses" : `Show all ${result.total}`}
            </button>
          </div>
          <hr className="divider" />
          {!shown.length && <p className="note">Nothing missed. Clean sweep.</p>}
          {shown.map((r, i) => (
            <div key={r.id} className={r.isCorrect ? "review right" : "review"}>
              <p>
                <span className="qnum">{r.topic || "—"}</span>
              </p>
              {r.scenarioId && scenarioCache[r.scenarioId] && (
                <div className="scenario-block">
                  <div className="eyebrow">{scenarioCache[r.scenarioId].title}</div>
                  <p>{scenarioCache[r.scenarioId].text}</p>
                </div>
              )}
              <p>{r.question}</p>
              {r.hasImage &&
                (imageCache[r.id] ? (
                  <img src={imageCache[r.id]} alt="" className="question-image" />
                ) : (
                  <p className="progress-note">Loading image…</p>
                ))}
              {(r.kind === "label" || r.kind === "match") && (
                <p className="progress-note">
                  {r.rightCount} of {r.partCount} parts correct
                </p>
              )}
              {!r.isCorrect && (
                <p className="answer-line">
                  You chose <span className="wrong-pick">{formatAnswer(r.chosen) || "nothing"}</span>
                </p>
              )}
              <p className="answer-line">
                Correct: <span className="right-pick">{formatAnswer(r.correctAnswer)}</span>
              </p>
              <p className="why">{r.explanation}</p>
            </div>
          ))}
        </div>
      </>
    );
  }

  /* ---------- taking ---------- */

  const q = questions[at];
  if (!q) {
    return (
      <>
        <div className="error">This subject has no approved questions yet.</div>
        <button className="btn btn-quiet" onClick={onDone}>
          Back to subjects
        </button>
      </>
    );
  }

  return (
    <div className="panel">
      <div className="spread">
        <div className="eyebrow">
          {subject.name}
          {examLabel ? ` · ${examLabel}` : ""}
        </div>
        <button className="btn btn-quiet btn-sm" onClick={onDone}>
          Quit
        </button>
      </div>
      <hr className="divider" />

      <div className="sheet">
        {questions.map((item, i) => (
          <button
            key={item.id}
            className={`bubble ${i === at ? "here" : answers[item.id] ? "filled" : ""}`}
            onClick={() => setAt(i)}
            aria-label={`Question ${i + 1}${answers[item.id] ? ", answered" : ""}`}
          >
            {i + 1}
          </button>
        ))}
      </div>

      <div className="qnum">
        Question {at + 1} of {questions.length}
      </div>
      {q.scenarioId &&
        (scenarioCache[q.scenarioId] ? (
          <div className="scenario-block">
            <div className="eyebrow">{scenarioCache[q.scenarioId].title}</div>
            <p>{scenarioCache[q.scenarioId].text}</p>
          </div>
        ) : (
          <p className="progress-note">Loading scenario…</p>
        ))}
      <p className="qtext">{q.question}</p>
      {q.hasImage &&
        (imageCache[q.id] ? (
          <img src={imageCache[q.id]} alt="" className="question-image" />
        ) : (
          <p className="progress-note">Loading image…</p>
        ))}

      {q.kind === "label" || q.kind === "match"
        ? q.letters.map((letter) => (
            <div key={letter} className="row" style={{ marginBottom: 8 }}>
              {q.kind === "match" ? <span>{letter}</span> : <span className="option-tag">{letter.toUpperCase()}</span>}
              <select
                value={(answers[q.id] && answers[q.id][letter]) || ""}
                onChange={(e) => pickLabel(q, letter, e.target.value)}
              >
                <option value="">—</option>
                {q.bank.map((term, i) => (
                  <option key={i} value={term}>
                    {term}
                  </option>
                ))}
              </select>
            </div>
          ))
        : q.options.map((opt, i) => {
            const selected = q.multiSelect
              ? Array.isArray(answers[q.id]) && answers[q.id].includes(opt)
              : answers[q.id] === opt;
            return (
              <button
                key={i}
                className={`option ${selected ? "picked" : ""}`}
                onClick={() => pickOption(q, opt)}
              >
                <span className={`option-mark ${q.multiSelect ? "square" : ""} ${selected ? "on" : ""}`} />
                <span className="option-tag">{LETTERS[i]}</span>
                <span>{opt}</span>
              </button>
            );
          })}

      <hr className="divider" />
      <div className="spread">
        <button className="btn btn-quiet" disabled={at === 0} onClick={() => setAt(at - 1)}>
          Back
        </button>
        <span className="progress-note">{Object.keys(answers).length} answered</span>
        {at < questions.length - 1 ? (
          <button className="btn" onClick={() => setAt(at + 1)}>
            Next
          </button>
        ) : (
          <button className="btn" onClick={finish}>
            Hand in test
          </button>
        )}
      </div>
    </div>
  );
}
