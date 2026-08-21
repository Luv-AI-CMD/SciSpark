import { useEffect, useState } from "react";
import { call } from "./api.js";

const LETTERS = ["A", "B", "C", "D", "E", "F"];
const TEST_LENGTH = 30;

function formatAnswer(x) {
  if (Array.isArray(x)) return x.join(", ");
  return x ?? "";
}

export default function Test({ student, subject, onDone }) {
  const [stage, setStage] = useState("loading");
  const [questions, setQuestions] = useState([]);
  const [answers, setAnswers] = useState({});
  const [at, setAt] = useState(0);
  const [result, setResult] = useState(null);
  const [showAll, setShowAll] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let cancelled = false;
    call("getTest", { subjectId: subject.id, length: TEST_LENGTH })
      .then((d) => {
        if (cancelled) return;
        setQuestions(d.questions);
        setStage("taking");
      })
      .catch((e) => !cancelled && setError(e.message));
    return () => {
      cancelled = true;
    };
  }, [subject.id]);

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
              <p>{r.question}</p>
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
        <div className="eyebrow">{subject.name}</div>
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
      <p className="qtext">{q.question}</p>

      {q.options.map((opt, i) => {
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
