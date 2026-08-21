import { useCallback, useEffect, useState } from "react";
import { call } from "./api.js";
import ScorePlot from "./ScorePlot.jsx";
import Test from "./Test.jsx";

const MIN_BANK = 10;

export default function Student({ student }) {
  const [subjects, setSubjects] = useState(null);
  const [scores, setScores] = useState({});
  const [active, setActive] = useState(null);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    setError("");
    try {
      const { subjects } = await call("listSubjects");
      setSubjects(subjects);
      const entries = await Promise.all(
        subjects.map(async (s) => {
          const { attempts } = await call("getScores", { student, subjectId: s.id });
          return [s.id, attempts];
        })
      );
      setScores(Object.fromEntries(entries));
    } catch (e) {
      setError(e.message);
    }
  }, [student]);

  useEffect(() => {
    load();
  }, [load]);

  if (active) {
    return (
      <Test
        student={student}
        subject={active}
        onDone={() => {
          setActive(null);
          load();
        }}
      />
    );
  }

  if (error) return <div className="error">{error}</div>;
  if (!subjects) return <p className="progress-note">Loading subjects…</p>;

  if (!subjects.length) {
    return (
      <div className="panel">
        <h2 className="panel-title">No subjects yet</h2>
        <p className="note">Ask your coach to add a subject and upload some study material.</p>
      </div>
    );
  }

  return (
    <>
      <p className="note">
        Pick a subject to start a 30-question test. Your last five scores are plotted on each card.
      </p>
      <div className="subject-grid">
        {subjects.map((s) => {
          const ready = s.approved >= MIN_BANK;
          return (
            <button
              key={s.id}
              className="subject-card"
              disabled={!ready}
              onClick={() => setActive(s)}
            >
              <h3>{s.name}</h3>
              <div className="bank-count">
                {ready ? `${s.approved} questions ready` : `${s.approved} questions — not enough yet`}
              </div>
              <ScorePlot attempts={scores[s.id] || []} />
            </button>
          );
        })}
      </div>
    </>
  );
}
