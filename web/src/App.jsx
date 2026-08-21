import { useEffect, useState } from "react";
import { call } from "./api.js";
import Student from "./Student.jsx";
import Coach from "./Coach.jsx";

export default function App() {
  const [who, setWho] = useState(() => localStorage.getItem("so.who") || null);
  const [students, setStudents] = useState(["Arsh", "Anayat"]);

  useEffect(() => {
    call("listSubjects")
      .then((d) => d.students?.length && setStudents(d.students))
      .catch(() => {});
  }, []);

  const choose = (name) => {
    localStorage.setItem("so.who", name);
    setWho(name);
  };
  const switchUser = () => {
    localStorage.removeItem("so.who");
    setWho(null);
  };

  return (
    <div className="wrap">
      <header className="masthead">
        <div>
          <div className="eyebrow">Science Olympiad · Division B</div>
          <h1>Practice Tests</h1>
        </div>
        {who && (
          <div className="row">
            <span className="tag">{who === "coach" ? "Coach" : who}</span>
            <button className="btn btn-quiet btn-sm" onClick={switchUser}>
              Switch
            </button>
          </div>
        )}
      </header>

      {!who && (
        <div className="panel">
          <h2 className="panel-title">Who's studying?</h2>
          <p className="note">Pick your name to see your subjects and score history.</p>
          <div className="row">
            {students.map((name) => (
              <button key={name} className="btn" onClick={() => choose(name)}>
                {name}
              </button>
            ))}
            <button className="btn btn-quiet" onClick={() => choose("coach")}>
              Coach
            </button>
          </div>
        </div>
      )}

      {who === "coach" && <Coach students={students} />}
      {who && who !== "coach" && <Student student={who} />}
    </div>
  );
}
