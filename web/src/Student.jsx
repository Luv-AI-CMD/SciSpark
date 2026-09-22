import { useCallback, useEffect, useState } from "react";
import { call } from "./api.js";
import ScorePlot from "./ScorePlot.jsx";
import Test, { TEST_LENGTH } from "./Test.jsx";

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

  // `active` is { subject, examKey } - examKey absent means a random test.
  if (active) {
    return (
      <Test
        student={student}
        subject={active.subject}
        examKey={active.examKey}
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
        Take a random {TEST_LENGTH}-question test, or sit one of the real exams end to end. Your
        last five scores are plotted on each card.
      </p>
      <div className="subject-grid">
        {subjects.map((s) => {
          const ready = s.approved >= MIN_BANK;
          const exams = s.sources || [];
          return (
            <div key={s.id} className={`subject-card${ready ? "" : " not-ready"}`}>
              <h3>{s.name}</h3>
              <div className="bank-count">
                {ready ? `${s.approved} questions ready` : `${s.approved} questions — not enough yet`}
              </div>
              <ScorePlot attempts={scores[s.id] || []} />

              <div className="card-actions">
                <button
                  className="btn btn-sm"
                  disabled={!ready}
                  onClick={() => setActive({ subject: s })}
                >
                  Random {TEST_LENGTH}
                </button>

                {exams.length > 0 && (
                  <>
                    <div className="eyebrow">Or sit a full exam</div>
                    <select
                      value=""
                      onChange={(e) =>
                        e.target.value && setActive({ subject: s, examKey: e.target.value })
                      }
                    >
                      <option value="">Choose an exam…</option>
                      {exams.map((x) => (
                        <option key={x.key} value={x.key}>
                          {x.label} — {x.count} questions
                        </option>
                      ))}
                    </select>
                  </>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </>
  );
}
