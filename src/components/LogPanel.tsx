import { Terminal } from 'lucide-react';
import type { LogEntry } from '../lib/types';

interface Props {
  logs: LogEntry[];
  onClear: () => void;
}

export default function LogPanel({ logs, onClear }: Props) {
  return (
    <section className="card" aria-label="Event log">
      <div className="spread">
        <h2 style={{ margin: 0 }}><Terminal size={17} /> Event Log</h2>
        <button className="btn btn-ghost btn-sm" onClick={onClear}>Clear</button>
      </div>
      <div className="log" style={{ marginTop: 10 }} role="log" aria-live="polite">
        {logs.length === 0 ? (
          <p className="muted">No events yet.</p>
        ) : (
          logs.map((l) => (
            <div key={l.id} className={`log-row ${l.level}`}>
              <time>{new Date(l.time).toLocaleTimeString('en-GB', { hour12: false })}</time>
              <span>{l.message}</span>
            </div>
          ))
        )}
      </div>
    </section>
  );
}
