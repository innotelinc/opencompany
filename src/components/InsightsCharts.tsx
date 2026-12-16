import type { EmployeeScorecard } from "@/lib/domain/scorecards";

function usd(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

export function SpendTrendChart({
  days,
}: {
  days: { date: string; label: string; cents: number; entries: number }[];
}) {
  const width = 640;
  const height = 190;
  const padX = 14;
  const padTop = 18;
  const baseline = height - 34;
  const max = Math.max(1, ...days.map((day) => day.cents));
  const step = days.length > 1 ? (width - padX * 2) / (days.length - 1) : 0;
  const points = days.map((day, index) => {
    const x = padX + index * step;
    const y = baseline - (day.cents / max) * (baseline - padTop);
    return { x, y, day };
  });
  const line = points.map((point) => `${point.x.toFixed(1)},${point.y.toFixed(1)}`).join(" ");
  const area = `${padX},${baseline} ${line} ${(padX + step * (days.length - 1)).toFixed(1)},${baseline}`;
  const total = days.reduce((sum, day) => sum + day.cents, 0);

  return (
    <div className="chart-card">
      <div className="spread">
        <span className="metric">
          <span className="label">Recorded in window</span>
          <span className="value">{usd(total)}</span>
        </span>
        <span className="tiny faint">{days.length} days</span>
      </div>
      <svg viewBox={`0 0 ${width} ${height}`} className="trend-svg" role="img" aria-label="Daily recorded spend">
        <defs>
          <linearGradient id="spendArea" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="var(--accent)" stopOpacity="0.35" />
            <stop offset="100%" stopColor="var(--accent)" stopOpacity="0" />
          </linearGradient>
        </defs>
        {[0, 0.5, 1].map((fraction) => {
          const y = baseline - fraction * (baseline - padTop);
          return (
            <line
              key={fraction}
              x1={padX}
              x2={width - padX}
              y1={y}
              y2={y}
              stroke="var(--line)"
              strokeDasharray={fraction === 0 ? undefined : "3 5"}
            />
          );
        })}
        <polygon points={area} fill="url(#spendArea)" />
        <polyline points={line} fill="none" stroke="var(--accent)" strokeWidth="2.5" strokeLinejoin="round" strokeLinecap="round" />
        {points.map((point) => (
          <circle key={point.day.date} cx={point.x} cy={point.y} r="3.2" fill="var(--bg-panel)" stroke="var(--accent)" strokeWidth="2">
            <title>{`${point.day.label}: ${usd(point.day.cents)} (${point.day.entries} entries)`}</title>
          </circle>
        ))}
        {days.map((day, index) => {
          if (index % 2 !== 0 && days.length > 10) return null;
          return (
            <text key={day.date} x={padX + index * step} y={height - 10} textAnchor="middle" className="trend-label">
              {day.label.split(" ")[1] ?? day.label}
            </text>
          );
        })}
      </svg>
    </div>
  );
}

export function GoalProgressChart({
  goals,
}: {
  goals: { id: string; title: string; status: string; completed: number; total: number; progress: number }[];
}) {
  if (goals.length === 0) {
    return <p className="small muted" style={{ margin: 0 }}>No goals yet. Submit a brief to start one.</p>;
  }
  return (
    <div className="progress-list">
      {goals.map((goal) => (
        <div key={goal.id} className="progress-row">
          <div className="spread">
            <span className="small">{goal.title}</span>
            <span className="tiny faint">
              {goal.completed}/{goal.total} tasks · {goal.progress}%
            </span>
          </div>
          <div
            className="progress"
            role="progressbar"
            aria-label={`${goal.title} progress`}
            aria-valuenow={goal.progress}
            aria-valuemin={0}
            aria-valuemax={100}
          >
            <span style={{ width: `${goal.progress}%` }} />
          </div>
        </div>
      ))}
    </div>
  );
}

export function WorkloadChart({
  rows,
}: {
  rows: { id: string; name: string; status: string; openTasks: number; completedTasks: number; totalTasks: number }[];
}) {
  if (rows.length === 0) {
    return <p className="small muted" style={{ margin: 0 }}>No employees yet.</p>;
  }
  const max = Math.max(1, ...rows.map((row) => row.totalTasks));
  return (
    <div className="progress-list">
      {rows.map((row) => (
        <div key={row.id} className="progress-row">
          <div className="spread">
            <span className="small">{row.name}</span>
            <span className="tiny faint">
              {row.completedTasks} done · {row.openTasks} open
            </span>
          </div>
          <div className="stacked-bar" aria-hidden>
            <span className="done" style={{ width: `${(row.completedTasks / max) * 100}%` }} />
            <span className="open" style={{ width: `${(row.openTasks / max) * 100}%` }} />
          </div>
        </div>
      ))}
    </div>
  );
}

export function ScorecardTable({ rows }: { rows: EmployeeScorecard[] }) {
  if (rows.length === 0) {
    return <p className="small muted" style={{ margin: 0 }}>No employees yet.</p>;
  }
  return (
    <div className="table-scroll">
      <table>
        <thead>
          <tr>
            <th>Employee</th>
            <th className="num">Done</th>
            <th className="num">Open</th>
            <th className="num">Run success</th>
            <th className="num">Review pass</th>
            <th className="num">Tokens</th>
            <th className="num">Spend</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.id}>
              <td>
                <span className="small">{row.name}</span>
                <br />
                <span className="tiny faint">{row.title}</span>
              </td>
              <td className="num small">{row.completedTasks}</td>
              <td className="num small">{row.openTasks}</td>
              <td className="num small">{row.runs > 0 ? `${Math.round(row.successRate * 100)}%` : "—"}</td>
              <td className="num small">{row.reviewPassRate === null ? "—" : `${Math.round(row.reviewPassRate * 100)}%`}</td>
              <td className="num small">{(row.tokensIn + row.tokensOut).toLocaleString()}</td>
              <td className="num small">{usd(row.costCents)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
