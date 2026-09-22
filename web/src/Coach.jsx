import { useCallback, useEffect, useState } from "react";
import { call, readFile, readImageForAttach, extractPdfText } from "./api.js";

const LETTERS = ["A", "B", "C", "D", "E", "F"];
const BATCH = 5;
const MIN_OPTIONS = 2;
const MAX_OPTIONS = 6;
const MIN_PARTS = 2;
const MAX_PARTS = 15;
// Import batches are driven by dedup, not a fixed question count, so this
// caps Gemini spend if a batch never converges to "nothing new found".
const MAX_IMPORT_BATCHES = 15;

export default function Coach({ students }) {
  const [pin, setPin] = useState(() => localStorage.getItem("so.pin") || "");
  const [entry, setEntry] = useState("");
  const [unlocked, setUnlocked] = useState(false);
  const [gateError, setGateError] = useState("");

  const [subjects, setSubjects] = useState([]);
  const [subject, setSubject] = useState(null);
  const [newSubject, setNewSubject] = useState("");
  const [error, setError] = useState("");
  const [scoresVersion, setScoresVersion] = useState(0);

  const refreshSubjects = useCallback(async () => {
    const { subjects } = await call("listSubjects");
    setSubjects(subjects);
    setSubject((cur) => (cur ? subjects.find((s) => s.id === cur.id) || null : null));
  }, []);

  const tryUnlock = useCallback(
    async (candidate) => {
      setGateError("");
      try {
        await call("allScores", {}, candidate);
        localStorage.setItem("so.pin", candidate);
        setPin(candidate);
        setUnlocked(true);
        await refreshSubjects();
      } catch (e) {
        setGateError(e.message);
      }
    },
    [refreshSubjects]
  );

  useEffect(() => {
    if (pin && !unlocked) tryUnlock(pin);
  }, [pin, unlocked, tryUnlock]);

  if (!unlocked) {
    return (
      <div className="panel">
        <h2 className="panel-title">Coach passcode</h2>
        <p className="note">
          This side uploads material and spends API credit, so it's behind a code. Students don't need one.
        </p>
        {gateError && <div className="error">{gateError}</div>}
        <div className="row">
          <input
            type="password"
            value={entry}
            placeholder="Passcode"
            onChange={(e) => setEntry(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && tryUnlock(entry)}
          />
          <button className="btn" onClick={() => tryUnlock(entry)}>
            Unlock
          </button>
        </div>
      </div>
    );
  }

  async function addSubject() {
    if (!newSubject.trim()) return;
    try {
      await call("addSubject", { name: newSubject.trim() }, pin);
      setNewSubject("");
      await refreshSubjects();
    } catch (e) {
      setError(e.message);
    }
  }

  async function removeSubject(s) {
    if (!window.confirm(`Delete ${s.name} and all ${s.approved + s.pending} of its questions?`)) return;
    try {
      await call("deleteSubject", { subjectId: s.id }, pin);
      if (subject?.id === s.id) setSubject(null);
      await refreshSubjects();
    } catch (e) {
      setError(e.message);
    }
  }

  return (
    <>
      {error && <div className="error">{error}</div>}

      <div className="panel">
        <h2 className="panel-title">Subjects</h2>
        <p className="note">One per Science Olympiad event. Pick one to work on it.</p>
        <div className="stack">
          {subjects.map((s) => (
            <div key={s.id} className="spread">
              <button
                className="btn btn-quiet btn-sm"
                onClick={() => setSubject(subject?.id === s.id ? null : s)}
              >
                {subject?.id === s.id ? "▾ " : "▸ "}
                {s.name}
              </button>
              <span className="bank-count">
                {s.approved} approved · {s.pending} waiting
              </span>
              <button className="btn btn-danger btn-sm" onClick={() => removeSubject(s)}>
                Delete
              </button>
            </div>
          ))}
        </div>
        <hr className="divider" />
        <div className="row">
          <input
            type="text"
            value={newSubject}
            placeholder="e.g. Meteorology"
            onChange={(e) => setNewSubject(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && addSubject()}
          />
          <button className="btn" onClick={addSubject}>
            Add subject
          </button>
        </div>
      </div>

      {subject && (
        <SubjectWorkspace
          key={subject.id}
          subject={subject}
          pin={pin}
          students={students}
          onChanged={refreshSubjects}
          onScoresChanged={() => setScoresVersion((v) => v + 1)}
        />
      )}

      <ScoreBoard pin={pin} students={students} subjects={subjects} refreshKey={scoresVersion} />
    </>
  );
}

/* ---------------- one subject ---------------- */

function SubjectWorkspace({ subject, pin, students, onChanged, onScoresChanged }) {
  const [sources, setSources] = useState([]);
  const [pending, setPending] = useState([]);
  const [approved, setApproved] = useState([]);
  const [showApproved, setShowApproved] = useState(false);
  const [busy, setBusy] = useState("");
  const [progress, setProgress] = useState(null);
  const [count, setCount] = useState(20);
  const [err, setErr] = useState("");
  const [clearing, setClearing] = useState("");
  const [retryNote, setRetryNote] = useState("");
  // null until scanned. Deliberately not part of reload() - that already fires
  // three parallel calls per subject open, and a scan is only wanted after an import.
  const [dups, setDups] = useState(null);
  const [dupBusy, setDupBusy] = useState(false);

  const [importMode, setImportMode] = useState("pair");
  const [extractMode, setExtractMode] = useState("pdf");
  const [testFile, setTestFile] = useState(null);
  const [keyFile, setKeyFile] = useState(null);
  const [sourceLabel, setSourceLabel] = useState("");
  const [reviewingImport, setReviewingImport] = useState(false);
  const [importProgress, setImportProgress] = useState(null);

  const reload = useCallback(async () => {
    try {
      const [s, p, a] = await Promise.all([
        call("listSources", { subjectId: subject.id }, pin),
        call("listQuestions", { subjectId: subject.id, status: "pending" }, pin),
        call("listQuestions", { subjectId: subject.id, status: "approved" }, pin),
      ]);
      setSources(s.sources);
      setPending(p.questions);
      setApproved(a.questions);
    } catch (e) {
      setErr(e.message);
    }
  }, [subject.id, pin]);

  async function scanDuplicates() {
    setDupBusy(true);
    setErr("");
    try {
      setDups(await call("findDuplicates", { subjectId: subject.id }, pin));
    } catch (e) {
      setErr(e.message);
    } finally {
      setDupBusy(false);
    }
  }

  // ids is whatever the coach chose - one copy, or every safe duplicate at once.
  // The server re-derives what's actually safe and ignores anything else.
  async function removeDuplicates(ids, confirmText) {
    if (!window.confirm(confirmText)) return;
    setDupBusy(true);
    setErr("");
    try {
      const r = await call("deleteDuplicates", { subjectId: subject.id, questionIds: ids }, pin);
      if (r.skipped) setErr(`${r.skipped} were left alone — the server no longer sees them as duplicates.`);
      await reload();
      await onChanged();
      setDups(await call("findDuplicates", { subjectId: subject.id }, pin));
    } catch (e) {
      setErr(e.message);
    } finally {
      setDupBusy(false);
    }
  }

  async function clearHistory(student) {
    if (!window.confirm(`Clear ${student}'s score history for ${subject.name}? This can't be undone.`)) return;
    setClearing(student);
    try {
      await call("clearAttempts", { subjectId: subject.id, student }, pin);
      await onScoresChanged();
    } catch (e) {
      setErr(e.message);
    }
    setClearing("");
  }

  useEffect(() => {
    reload();
  }, [reload]);

  async function upload(fileList) {
    const files = Array.from(fileList);
    if (!files.length) return;
    setErr("");
    for (let i = 0; i < files.length; i++) {
      setBusy(`Reading ${files[i].name} (${i + 1} of ${files.length})…`);
      try {
        const file = await readFile(files[i]);
        await call("addSource", { subjectId: subject.id, subjectName: subject.name, file }, pin);
      } catch (e) {
        setErr(e.message);
      }
    }
    setBusy("");
    await reload();
  }

  async function generate() {
    setErr("");
    setProgress({ done: 0, total: count });
    let done = 0;
    let rounds = 0;
    while (done < count && rounds < count) {
      rounds++;
      try {
        const r = await call(
          "generateBatch",
          { subjectId: subject.id, subjectName: subject.name, count: Math.min(BATCH, count - done) },
          pin,
          (attempt, of) => setRetryNote(`Gemini is busy - retrying (${attempt} of ${of})…`)
        );
        done += r.added || 0;
        setProgress({ done, total: count });
        setRetryNote("");
      } catch (e) {
        setErr(e.message);
        break;
      }
    }
    setRetryNote("");
    setProgress(null);
    await reload();
    await onChanged();
  }

  const importReady = testFile && sourceLabel.trim() && (importMode === "self" || keyFile);

  async function runImport() {
    setReviewingImport(false);
    setErr("");
    setImportProgress({ batches: 0, added: 0 });
    try {
      const read = extractMode === "text" ? extractPdfText : readFile;
      const testData = await read(testFile);
      const keyData = importMode === "pair" ? await read(keyFile) : null;
      let totalAdded = 0;
      let consecutiveEmpty = 0;
      for (let batch = 1; batch <= MAX_IMPORT_BATCHES; batch++) {
        const r = await call(
          "importExamBatch",
          {
            subjectId: subject.id,
            subjectName: subject.name,
            sourceLabel: sourceLabel.trim(),
            testFile: testData,
            keyFile: keyData,
          },
          pin,
          (attempt, of) => setRetryNote(`Gemini is busy - retrying (${attempt} of ${of})…`)
        );
        setRetryNote("");
        totalAdded += r.added || 0;
        setImportProgress({ batches: batch, added: totalAdded });
        if ((r.added || 0) === 0) {
          consecutiveEmpty++;
          // Two zero-added calls in a row before stopping, not one - a
          // single empty batch can mean "genuinely done" or "dedup being
          // over-aggressive" (see CLAUDE.md Known issues), and one extra
          // call is cheap insurance against stopping too early.
          if (consecutiveEmpty >= 2) break;
        } else {
          consecutiveEmpty = 0;
        }
      }
    } catch (e) {
      setErr(e.message);
    }
    setRetryNote("");
    setImportProgress(null);
    await reload();
    await onChanged();
  }

  return (
    <>
      <div className="panel">
        <div className="eyebrow">{subject.name}</div>
        <h2 className="panel-title">Study material</h2>
        <p className="note">
          PDF, PNG, JPG, or plain text. Word, PowerPoint, and Google Docs need exporting to PDF first. Each
          file is condensed into an outline and the file itself is discarded — add more any time to widen the
          question pool.
        </p>
        {err && <div className="error">{err}</div>}
        <input
          type="file"
          multiple
          accept=".pdf,.png,.jpg,.jpeg,.txt,.md,.csv"
          onChange={(e) => {
            upload(e.target.files);
            e.target.value = "";
          }}
        />
        {busy && <p className="progress-note">{busy}</p>}
        <div className="stack" style={{ marginTop: 14 }}>
          {sources.map((s) => (
            <div key={s.id} className="spread">
              <span style={{ fontSize: 14 }}>{s.fileName}</span>
              <button
                className="btn btn-danger btn-sm"
                onClick={async () => {
                  await call("deleteSource", { subjectId: subject.id, sourceId: s.id }, pin);
                  reload();
                }}
              >
                Remove
              </button>
            </div>
          ))}
          {!sources.length && <p className="progress-note">No material uploaded yet.</p>}
        </div>
      </div>

      <div className="panel">
        <h2 className="panel-title">Write questions</h2>
        <p className="note">
          New questions land in the review queue below. Nothing reaches the students until you approve it.
        </p>
        <div className="row">
          <input
            type="number"
            min="5"
            max="60"
            step="5"
            value={count}
            onChange={(e) => setCount(Number(e.target.value))}
            style={{ width: 80 }}
          />
          <button className="btn" disabled={!sources.length || !!progress} onClick={generate}>
            {progress ? "Writing…" : "Write questions"}
          </button>
          {progress && (
            <span className="progress-note">
              {progress.done} of {progress.total} written{retryNote ? ` — ${retryNote}` : ""}
            </span>
          )}
        </div>
      </div>

      <div className="panel">
        <h2 className="panel-title">Import from an exam</h2>
        <p className="note">
          Pull questions verbatim from a past exam PDF instead of generating new ones. Imported questions
          land in the review queue below, same as generated ones.
        </p>
        <div className="row">
          <button
            className={`btn btn-sm ${importMode === "pair" ? "" : "btn-quiet"}`}
            onClick={() => setImportMode("pair")}
          >
            Separate test + key
          </button>
          <button
            className={`btn btn-sm ${importMode === "self" ? "" : "btn-quiet"}`}
            onClick={() => setImportMode("self")}
          >
            Self-contained
          </button>
        </div>
        <div className="row" style={{ marginTop: 8 }}>
          <span style={{ fontSize: 14 }}>Reading mode</span>
          <select value={extractMode} onChange={(e) => setExtractMode(e.target.value)}>
            <option value="pdf">Full PDF (reads visual answer marks)</option>
            <option value="text">Text extract (cheaper, no visual cues)</option>
          </select>
        </div>
        {extractMode === "text" && (
          <p className="note" style={{ marginTop: 6 }}>
            Sends far fewer tokens to Gemini, but can't see colored/bold answer markings or diagrams — read
            everything extra carefully before approving.
          </p>
        )}
        <div className="stack" style={{ marginTop: 10 }}>
          <div>
            <div style={{ fontSize: 14, marginBottom: 4 }}>{importMode === "pair" ? "Test PDF" : "Exam PDF"}</div>
            <input type="file" accept=".pdf" onChange={(e) => setTestFile(e.target.files[0] || null)} />
          </div>
          {importMode === "pair" && (
            <div>
              <div style={{ fontSize: 14, marginBottom: 4 }}>Answer key PDF</div>
              <input type="file" accept=".pdf" onChange={(e) => setKeyFile(e.target.files[0] || null)} />
            </div>
          )}
          <input
            type="text"
            placeholder="Source label, e.g. BullSO 2026"
            value={sourceLabel}
            onChange={(e) => setSourceLabel(e.target.value)}
          />
        </div>
        {!reviewingImport && !importProgress && (
          <button
            className="btn"
            disabled={!importReady}
            onClick={() => setReviewingImport(true)}
            style={{ marginTop: 10 }}
          >
            Review import
          </button>
        )}
        {reviewingImport && (
          <div style={{ border: "2px solid var(--ink)", padding: 14, marginTop: 10 }}>
            <p style={{ marginTop: 0 }}>
              Import questions from <strong>{testFile.name}</strong>
              {importMode === "pair" && (
                <>
                  , using <strong>{keyFile.name}</strong> as its answer key
                </>
              )}
              ?
            </p>
            <div className="row">
              <button className="btn" onClick={runImport}>
                Confirm & import
              </button>
              <button className="btn btn-quiet btn-sm" onClick={() => setReviewingImport(false)}>
                Cancel
              </button>
            </div>
          </div>
        )}
        {importProgress && (
          <p className="progress-note" style={{ marginTop: 10 }}>
            Imported {importProgress.added} question{importProgress.added === 1 ? "" : "s"} so far
            ({importProgress.batches} batch{importProgress.batches === 1 ? "" : "es"})…
            {retryNote ? ` ${retryNote}` : ""}
          </p>
        )}
      </div>

      <div className="panel">
        <h2 className="panel-title">Review queue · {pending.length} waiting</h2>
        <p className="note">
          Check the marked answer on each one. Generated questions are usually right, but a wrong key teaches
          a wrong fact — so read before approving. A question tagged "Needs image" can't be approved until
          you attach one. Labeling questions are scored by partial credit — some correct parts still count.
        </p>
        {!pending.length && <p className="progress-note">Queue is empty.</p>}
        {pending.map((q) => (
          <QuestionEditor
            key={q.id}
            q={q}
            subjectId={subject.id}
            pin={pin}
            onChanged={async () => {
              await reload();
              await onChanged();
            }}
          />
        ))}
      </div>

      <div className="panel">
        <div className="spread">
          <h2 className="panel-title">Approved questions · {approved.length} approved</h2>
          <button className="btn btn-quiet btn-sm" onClick={() => setShowApproved(!showApproved)}>
            {showApproved ? "Hide" : "Show"}
          </button>
        </div>
        <p className="note">
          These are live in the student rotation. Unapprove to pull one back into the review queue, or discard
          it entirely.
        </p>
        {showApproved && (
          <>
            {!approved.length && <p className="progress-note">Nothing approved yet.</p>}
            {approved.map((q) => (
              <QuestionEditor
                key={q.id}
                q={q}
                subjectId={subject.id}
                pin={pin}
                onChanged={async () => {
                  await reload();
                  await onChanged();
                }}
              />
            ))}
          </>
        )}
      </div>

      <div className="panel">
        <div className="spread">
          <h2 className="panel-title">
            Duplicate questions
            {dups ? ` · ${dups.groups.length} group${dups.groups.length === 1 ? "" : "s"}` : ""}
          </h2>
          <button className="btn btn-quiet btn-sm" onClick={scanDuplicates} disabled={dupBusy}>
            {dupBusy ? "Working…" : dups ? "Rescan" : "Scan"}
          </button>
        </div>
        <p className="note">
          Finds questions with identical wording. Import doesn&apos;t always catch repeats — a paper
          brought in twice under two names, or the same question pulled by two batches — and a
          duplicate means a student can meet the same question twice in one test. Worth a scan after
          every import.
        </p>

        {dups && !dups.groups.length && (
          <p className="progress-note">No duplicates in {dups.scanned} questions.</p>
        )}

        {dups && dups.groups.length > 0 && (
          <>
            <div className="spread">
              <span className="bank-count">
                {dups.safeCount} safe to delete · {dups.groups.filter((g) => !g.safe).length} need your eyes
              </span>
              {dups.safeCount > 0 && (
                <button
                  className="btn btn-danger btn-sm"
                  disabled={dupBusy}
                  onClick={() =>
                    removeDuplicates(
                      dups.groups.filter((g) => g.safe).flatMap((g) => g.copies.filter((c) => !c.keep).map((c) => c.id)),
                      `Delete ${dups.safeCount} duplicate question${dups.safeCount === 1 ? "" : "s"}? The first-imported copy of each is kept. This can't be undone.`
                    )
                  }
                >
                  Delete all {dups.safeCount}
                </button>
              )}
            </div>
            <hr className="divider" />

            {dups.groups.map((g, i) => (
              <div key={i} className="dup-group">
                {/* On a held group, differing answers are the expected case - same
                    wording, different diagram - so the warning would be misleading. */}
                {g.answersDiffer && g.safe && (
                  <div className="eyebrow dup-warn">Same question, different answer key — one is wrong</div>
                )}
                <p className="qtext">{g.copies[0].question}</p>
                {!g.safe && <p className="note">{g.reason}</p>}

                {g.copies.map((c) => (
                  <div key={c.id} className="spread dup-copy">
                    <span className="tag">
                      {c.keep ? "KEEP" : "DUPLICATE"} ·{" "}
                      {c.sourceLabel
                        ? `${c.sourceLabel}${c.section ? ` — ${c.section}` : ""}, Q${c.originalNumber}`
                        : "no source tag"}
                      {c.answer ? ` · ${c.answer}` : ""}
                    </span>
                    {g.safe && !c.keep && (
                      <button
                        className="btn btn-danger btn-sm"
                        disabled={dupBusy}
                        onClick={() => removeDuplicates([c.id], "Delete this copy? This can't be undone.")}
                      >
                        Discard
                      </button>
                    )}
                  </div>
                ))}
              </div>
            ))}
          </>
        )}
      </div>

      <div className="panel">
        <h2 className="panel-title">Test data</h2>
        <p className="note">
          Clears a student's score history for this subject — handy for wiping test runs made while verifying
          changes. Doesn't touch the question bank.
        </p>
        <div className="stack">
          {students.map((student) => (
            <div key={student} className="spread">
              <span>{student}</span>
              <button
                className="btn btn-danger btn-sm"
                disabled={clearing === student}
                onClick={() => clearHistory(student)}
              >
                Clear history
              </button>
            </div>
          ))}
        </div>
      </div>
    </>
  );
}

/* ---------------- review one question ---------------- */

function QuestionEditor({ q, subjectId, pin, onChanged }) {
  const isPartsBased = q.kind === "label" || q.kind === "match";
  const [draft, setDraft] = useState(() =>
    isPartsBased
      ? { ...q }
      : {
          ...q,
          multiSelect: q.multiSelect === true,
          answer:
            q.multiSelect === true
              ? Array.isArray(q.answer) ? q.answer : [q.answer]
              : Array.isArray(q.answer) ? q.answer[0] ?? 0 : q.answer,
        }
  );
  const [saving, setSaving] = useState(false);

  // Set once at import/generation, never re-derived on this component.
  const needsImage = q.needsImage === true;
  // Local, so attach/remove reflect immediately without a parent reload -
  // same reasoning as why `draft` itself only syncs back on save.
  const [hasImage, setHasImage] = useState(q.hasImage === true);
  const [imageUrl, setImageUrl] = useState(null);
  const [imageBusy, setImageBusy] = useState(false);
  const [imageError, setImageError] = useState("");

  // Read-only here - editing a shared scenario safely across every
  // question that references it is a reasonable follow-up, not built yet.
  const [scenario, setScenario] = useState(null);
  useEffect(() => {
    if (!q.scenarioId) return;
    let cancelled = false;
    call("getScenario", { subjectId, scenarioId: q.scenarioId }, pin).then((res) => {
      if (!cancelled && res.text) setScenario(res);
    });
    return () => {
      cancelled = true;
    };
  }, [q.scenarioId, subjectId, pin]);

  useEffect(() => {
    if (!hasImage) {
      setImageUrl(null);
      return;
    }
    let cancelled = false;
    call("getImage", { subjectId, questionId: q.id }, pin).then((res) => {
      if (!cancelled && res.data) setImageUrl(`data:${res.mediaType};base64,${res.data}`);
    });
    return () => {
      cancelled = true;
    };
  }, [hasImage, subjectId, q.id, pin]);

  async function attachImage(file) {
    setImageBusy(true);
    setImageError("");
    try {
      const { mediaType, data } = await readImageForAttach(file);
      await call("attachImage", { subjectId, questionId: q.id, mediaType, data }, pin);
      setHasImage(true);
    } catch (e) {
      setImageError(e.message);
    }
    setImageBusy(false);
  }

  async function removeImage() {
    setImageBusy(true);
    await call("removeImage", { subjectId, questionId: q.id }, pin);
    setHasImage(false);
    setImageBusy(false);
  }

  const patch = (fields) => setDraft({ ...draft, ...fields });
  const setOption = (i, value) => {
    const options = [...draft.options];
    options[i] = value;
    patch({ options });
  };

  function toggleMultiSelect() {
    if (draft.multiSelect) {
      const first = Array.isArray(draft.answer) ? draft.answer[0] ?? 0 : draft.answer;
      patch({ multiSelect: false, answer: first });
    } else {
      const arr = Array.isArray(draft.answer) ? draft.answer : [draft.answer];
      patch({ multiSelect: true, answer: arr });
    }
  }

  function toggleAnswer(i) {
    if (draft.multiSelect) {
      const next = draft.answer.includes(i)
        ? draft.answer.filter((x) => x !== i)
        : [...draft.answer, i].sort((a, b) => a - b);
      patch({ answer: next });
    } else {
      patch({ answer: i });
    }
  }

  function addOption() {
    if (draft.options.length >= MAX_OPTIONS) return;
    patch({ options: [...draft.options, ""] });
  }

  function removeOption(i) {
    if (draft.options.length <= MIN_OPTIONS) return;
    const options = draft.options.filter((_, idx) => idx !== i);
    const reindex = (x) => (x > i ? x - 1 : x);
    const answer = draft.multiSelect
      ? draft.answer.filter((x) => x !== i).map(reindex)
      : draft.answer === i
      ? 0
      : reindex(draft.answer);
    patch({ options, answer });
  }

  const setPart = (i, field, value) => {
    const parts = draft.parts.map((p, idx) => (idx === i ? { ...p, [field]: value } : p));
    patch({ parts });
  };
  function addPart() {
    if (draft.parts.length >= MAX_PARTS) return;
    patch({ parts: [...draft.parts, { letter: String.fromCharCode(97 + draft.parts.length), answer: "" }] });
  }
  function removePart(i) {
    if (draft.parts.length <= MIN_PARTS) return;
    patch({ parts: draft.parts.filter((_, idx) => idx !== i) });
  }

  const hasAnswer = draft.multiSelect ? draft.answer.length > 0 : true;
  const partsOk = !isPartsBased || draft.parts.every((p) => p.letter.trim() && p.answer.trim());
  const imageOk = !needsImage || hasImage;
  const primaryStatus = q.status === "approved" ? "pending" : "approved";
  const primaryLabel = q.status === "approved" ? "Unapprove" : "Approve";

  async function send(status) {
    setSaving(true);
    await call(
      "updateQuestion",
      {
        subjectId,
        questionId: q.id,
        patch: isPartsBased
          ? {
              question: draft.question,
              explanation: draft.explanation,
              topic: draft.topic,
              parts: draft.parts,
              ...(status ? { status } : {}),
            }
          : {
              question: draft.question,
              options: draft.options,
              answer: draft.answer,
              explanation: draft.explanation,
              topic: draft.topic,
              multiSelect: draft.multiSelect,
              ...(status ? { status } : {}),
            },
      },
      pin
    );
    setSaving(false);
    if (status) await onChanged();
  }

  async function remove() {
    await call("deleteQuestion", { subjectId, questionId: q.id }, pin);
    await onChanged();
  }

  return (
    <div style={{ borderTop: "1px solid var(--grid)", paddingTop: 16, marginTop: 16 }}>
      <div className="spread">
        <div className="row">
          <span className="tag">
            {draft.sourceLabel
              ? `${draft.sourceLabel}${draft.section ? ` — ${draft.section}` : ""}, Q${draft.originalNumber}`
              : draft.topic || "untagged"}
          </span>
          {draft.synthesized && <span className="tag">AI-written distractors — verify</span>}
        </div>
        {!isPartsBased && (
          <button className="btn btn-quiet btn-sm" onClick={toggleMultiSelect}>
            {draft.multiSelect ? "Multi-select" : "Single-select"}
          </button>
        )}
      </div>
      {scenario && (
        <div style={{ border: "1px solid var(--grid)", padding: 10, marginTop: 8 }}>
          <div className="eyebrow">{scenario.title}</div>
          <p style={{ fontSize: 14, whiteSpace: "pre-wrap", marginBottom: 0 }}>{scenario.text}</p>
        </div>
      )}
      {(needsImage || hasImage) && (
        <div className="stack" style={{ marginTop: 8 }}>
          {needsImage && !hasImage && (
            <p className="error">Needs image — attach one before this can be approved.</p>
          )}
          {imageUrl && (
            <img src={imageUrl} alt="" style={{ maxWidth: 240, border: "1px solid var(--grid)" }} />
          )}
          <div className="row">
            <input
              type="file"
              accept="image/*"
              disabled={imageBusy}
              onChange={(e) => {
                const file = e.target.files[0];
                if (file) attachImage(file);
                e.target.value = "";
              }}
            />
            <div
              className="paste-zone"
              tabIndex={0}
              onPaste={(e) => {
                const item = Array.from(e.clipboardData?.items || []).find((i) => i.type.startsWith("image/"));
                const file = item?.getAsFile();
                if (file) {
                  attachImage(file);
                  e.preventDefault();
                }
              }}
            >
              Click here, then paste a screenshot (Ctrl+V)
            </div>
            {hasImage && (
              <button className="btn btn-quiet btn-sm" disabled={imageBusy} onClick={removeImage}>
                Remove image
              </button>
            )}
          </div>
          {imageError && <p className="error">{imageError}</p>}
        </div>
      )}
      <textarea rows="2" value={draft.question} onChange={(e) => patch({ question: e.target.value })} style={{ marginTop: 8 }} />
      {isPartsBased ? (
        <div className="stack" style={{ marginTop: 8 }}>
          {draft.parts.map((p, i) => (
            <div key={i} className="row">
              <input
                type="text"
                value={p.letter}
                onChange={(e) => setPart(i, "letter", e.target.value)}
                placeholder={q.kind === "match" ? "Term" : undefined}
                style={q.kind === "match" ? { flex: 1, minWidth: 160 } : { width: 50 }}
              />
              <input
                type="text"
                value={p.answer}
                onChange={(e) => setPart(i, "answer", e.target.value)}
                placeholder={q.kind === "match" ? "Correct match for this term" : "Correct term for this label"}
                style={{ flex: 1, minWidth: 200 }}
              />
              <button
                className="btn btn-quiet btn-sm"
                disabled={draft.parts.length <= MIN_PARTS}
                onClick={() => removePart(i)}
                title="Remove part"
              >
                Remove
              </button>
            </div>
          ))}
          <button
            className="btn btn-quiet btn-sm"
            disabled={draft.parts.length >= MAX_PARTS}
            onClick={addPart}
            style={{ marginTop: 6 }}
          >
            + Add part
          </button>
        </div>
      ) : (
        <>
          <div className="stack" style={{ marginTop: 8 }}>
            {draft.options.map((opt, i) => {
              const isAnswer = draft.multiSelect ? draft.answer.includes(i) : draft.answer === i;
              return (
                <div key={i} className="row">
                  <button
                    className="btn btn-sm btn-quiet"
                    onClick={() => toggleAnswer(i)}
                    title="Mark as a correct answer"
                    style={{ display: "flex", alignItems: "center", gap: 6 }}
                  >
                    <span className={`option-mark ${draft.multiSelect ? "square" : ""} ${isAnswer ? "on" : ""}`} />
                    {LETTERS[i]}
                  </button>
                  <input type="text" value={opt} onChange={(e) => setOption(i, e.target.value)} style={{ flex: 1, minWidth: 200 }} />
                  <button
                    className="btn btn-quiet btn-sm"
                    disabled={draft.options.length <= MIN_OPTIONS}
                    onClick={() => removeOption(i)}
                    title="Remove option"
                  >
                    Remove
                  </button>
                </div>
              );
            })}
          </div>
          <button
            className="btn btn-quiet btn-sm"
            disabled={draft.options.length >= MAX_OPTIONS}
            onClick={addOption}
            style={{ marginTop: 6 }}
          >
            + Add option
          </button>
        </>
      )}
      <textarea
        rows="2"
        value={draft.explanation}
        onChange={(e) => patch({ explanation: e.target.value })}
        style={{ marginTop: 8 }}
      />
      {!isPartsBased && !hasAnswer && (
        <p className="error" style={{ marginTop: 8 }}>
          Mark at least one correct answer.
        </p>
      )}
      {isPartsBased && !partsOk && (
        <p className="error" style={{ marginTop: 8 }}>
          {q.kind === "match" ? "Every term needs a correct match." : "Every part needs a letter and a correct term."}
        </p>
      )}
      <div className="row" style={{ marginTop: 8 }}>
        <button
          className="btn"
          disabled={saving || (primaryStatus === "approved" && (!hasAnswer || !partsOk || !imageOk))}
          onClick={() => send(primaryStatus)}
        >
          {primaryLabel}
        </button>
        <button className="btn btn-quiet btn-sm" disabled={saving} onClick={() => send(null)}>
          Save edits
        </button>
        <button className="btn btn-danger btn-sm" onClick={remove}>
          Discard
        </button>
      </div>
    </div>
  );
}

/* ---------------- scores ---------------- */

function ScoreBoard({ pin, students, subjects, refreshKey }) {
  const [scores, setScores] = useState(null);

  useEffect(() => {
    call("allScores", {}, pin)
      .then((d) => setScores(d.scores))
      .catch(() => {});
  }, [pin, refreshKey]);

  const nameOf = (id) => subjects.find((s) => s.id === id)?.name || "Removed subject";

  return (
    <div className="panel">
      <h2 className="panel-title">Recent attempts</h2>
      {!scores && <p className="progress-note">Loading…</p>}
      {scores &&
        students.map((student) => (
          <div key={student} style={{ marginBottom: 18 }}>
            <div className="eyebrow">{student}</div>
            {!scores[student]?.length && <p className="progress-note">No tests taken yet.</p>}
            {scores[student]?.slice(0, 10).map((a, i) => (
              <div key={i} className="spread" style={{ fontSize: 14, padding: "4px 0" }}>
                <span>{nameOf(a.subjectId)}</span>
                <span className="bank-count">
                  {new Date(a.takenAt).toLocaleDateString()} · {a.correct}/{a.total} ·{" "}
                  {Math.round((a.correct / a.total) * 100)}%
                </span>
              </div>
            ))}
          </div>
        ))}
    </div>
  );
}
