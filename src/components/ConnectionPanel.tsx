import { useState } from 'react';
import { Plug, PlugZap, FlaskConical, X } from 'lucide-react';

interface Props {
  open: boolean;
  onClose: () => void;
  onConnectLive: (appId: string, token: string) => void;
  onConnectDemo: () => void;
  initialAppId: string;
  initialToken: string;
}

export default function ConnectionPanel({ open, onClose, onConnectLive, onConnectDemo, initialAppId, initialToken }: Props) {
  const [appId, setAppId] = useState(initialAppId);
  const [token, setToken] = useState(initialToken);

  if (!open) return null;

  return (
    <div className="modal-backdrop" onClick={onClose} role="dialog" aria-modal="true" aria-label="Connect to Deriv">
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="spread">
          <h2>Connect to Deriv</h2>
          <button className="btn btn-ghost btn-sm" onClick={onClose} aria-label="Close"><X size={16} /></button>
        </div>
        <p className="muted">
          The app connects directly from your browser to Deriv's official WebSocket API
          (<code>wss://ws.derivws.com/websockets/v3</code>). Your token never leaves your browser and is never sent to any other server.
        </p>

        <div className="field">
          <label>Deriv App ID</label>
          <input value={appId} onChange={(e) => setAppId(e.target.value)} placeholder="1089" inputMode="numeric" />
          <div className="hint">Default 1089 is Deriv's public demo app_id. Use your own app_id from api.deriv.com for production.</div>
        </div>

        <div className="field">
          <label>Deriv API token (optional for live ticks; required for trading)</label>
          <input type="password" value={token} onChange={(e) => setToken(e.target.value)} placeholder="Paste token from api.deriv.com → API token" autoComplete="off" />
          <div className="hint">Stored only in this browser's localStorage. Create a token at api.deriv.com with read + trade scopes. Use a demo account token first.</div>
        </div>

        <div className="banner warn">
          <strong>Risk warning:</strong> Automated trading can lose money. Start with a Deriv demo account, verify the tick trigger and stakes, and never trade money you cannot afford to lose.
        </div>

        <div className="row" style={{ marginTop: 12 }}>
          <button className="btn btn-primary" onClick={() => { onConnectLive(appId, token); onClose(); }}>
            <PlugZap size={15} /> Connect live
          </button>
          <button className="btn" onClick={() => { onConnectDemo(); onClose(); }}>
            <FlaskConical size={15} /> Use demo simulator
          </button>
          <button className="btn btn-ghost" onClick={onClose}><Plug size={15} /> Cancel</button>
        </div>
      </div>
    </div>
  );
}
