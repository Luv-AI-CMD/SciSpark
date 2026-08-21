const LEFT = 22;
const RIGHT = 146;
const TOP = 8;
const BOTTOM = 58;

// Plots the last five attempts the way you'd sketch them in a lab notebook:
// percentage up the side, one tick per attempt along the bottom.
export default function ScorePlot({ attempts = [] }) {
  if (!attempts.length) {
    return <p className="plot-empty">no attempts recorded</p>;
  }

  const pct = (a) => (a.total ? (a.correct / a.total) * 100 : 0);
  const y = (p) => BOTTOM - (p / 100) * (BOTTOM - TOP);
  const x = (i) =>
    attempts.length === 1 ? (LEFT + RIGHT) / 2 : LEFT + 8 + (i * (RIGHT - LEFT - 16)) / (attempts.length - 1);

  const points = attempts.map((a, i) => ({ x: x(i), y: y(pct(a)), pct: pct(a), a }));
  const last = points[points.length - 1];
  const passing = last.pct >= 70;

  return (
    <svg className="plot" viewBox="0 0 150 76" role="img" aria-label={`Score history, most recent ${Math.round(last.pct)} percent`}>
      {[0, 25, 50, 75, 100].map((p) => (
        <line
          key={p}
          x1={LEFT}
          x2={RIGHT}
          y1={y(p)}
          y2={y(p)}
          stroke="var(--grid)"
          strokeWidth={p === 0 || p === 100 ? 0.8 : 0.4}
        />
      ))}

      <line x1={LEFT} x2={LEFT} y1={TOP} y2={BOTTOM} stroke="var(--rule)" strokeWidth="0.8" />

      {[0, 50, 100].map((p) => (
        <text key={p} x={LEFT - 4} y={y(p) + 2.4} textAnchor="end" fontFamily="var(--mono)" fontSize="6" fill="var(--ink-2)">
          {p}
        </text>
      ))}

      <polyline
        className="plot-line"
        points={points.map((p) => `${p.x},${p.y}`).join(" ")}
        fill="none"
        stroke="var(--ink)"
        strokeWidth="1.3"
        strokeLinejoin="round"
        strokeLinecap="round"
      />

      {points.map((p, i) => (
        <circle
          key={i}
          cx={p.x}
          cy={p.y}
          r={i === points.length - 1 ? 3 : 2.2}
          fill={i === points.length - 1 ? (passing ? "var(--green)" : "var(--red)") : "var(--card)"}
          stroke={i === points.length - 1 ? (passing ? "var(--green)" : "var(--red)") : "var(--ink)"}
          strokeWidth="1.1"
        />
      ))}

      {points.map((p, i) => (
        <text key={`t${i}`} x={p.x} y={BOTTOM + 9} textAnchor="middle" fontFamily="var(--mono)" fontSize="5.5" fill="var(--ink-2)">
          {new Date(p.a.takenAt).toLocaleDateString(undefined, { month: "numeric", day: "numeric" })}
        </text>
      ))}

      <text x={RIGHT} y={72} textAnchor="end" fontFamily="var(--mono)" fontSize="7" fill="var(--ink-2)">
        latest {last.a.correct}/{last.a.total}
      </text>
    </svg>
  );
}
