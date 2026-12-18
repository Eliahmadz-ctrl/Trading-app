"""
Direction-themed dark-mode candlestick chart generator.
BUY green theme vs SELL red theme with EMA20, entry line, POC.
Returns PNG bytes in-memory.
"""
import io
import pandas as pd
import numpy as np
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import matplotlib.patches as mpatches
from matplotlib.colors import to_rgba

DARK_BG = "#0B0E14"
GRID = "#1E2637"
TEXT = "#E6EAF2"
MUTED = "#8A94B0"

def generate_chart(df: pd.DataFrame, asset: str, direction: str, ema20: pd.Series = None, entry_price: float = None) -> bytes:
    # Use last 60 candles for view
    view = df.tail(60).copy().reset_index(drop=True)
    fig, ax = plt.subplots(figsize=(10, 5.2), dpi=160)
    fig.patch.set_facecolor(DARK_BG)
    ax.set_facecolor(DARK_BG)

    # Theme colors
    is_call = direction.upper() == "CALL"
    bull_color = "#00D084"  # green
    bear_color = "#FF3B5B"  # red
    theme = bull_color if is_call else bear_color
    theme_light = to_rgba(theme, 0.15)

    # Candles
    for i, row in view.iterrows():
        o, h, l, c = row["open"], row["high"], row["low"], row["close"]
        color = bull_color if c >= o else bear_color
        # wick
        ax.plot([i, i], [l, h], color=color, linewidth=1.2, alpha=0.9)
        # body
        body_bottom = min(o, c)
        body_height = abs(c - o)
        if body_height < (h - l) * 0.02:
            body_height = (h - l) * 0.04
        rect = mpatches.Rectangle((i - 0.35, body_bottom), 0.7, max(body_height, (h - l) * 0.03),
                                  facecolor=color, edgecolor=color, linewidth=0.8, zorder=3)
        ax.add_patch(rect)

    # EMA20
    if ema20 is not None:
        e = ema20.tail(60).reset_index(drop=True)
        ax.plot(e.index, e.values, color="#4F8CFF", linewidth=1.4, alpha=0.95, label="EMA20")

    # Entry line
    if entry_price:
        ax.axhline(entry_price, color=theme, linestyle="--", linewidth=1.6, alpha=0.9)
        ax.fill_between(view.index, entry_price, view["close"].iloc[-1], color=theme, alpha=0.06)
        ax.text(view.index[-1] + 0.6, entry_price, f" ENTRY {entry_price:.5f}", color=theme, fontsize=8, va="center", weight="bold",
                bbox=dict(boxstyle="round,pad=0.3", facecolor=DARK_BG, edgecolor=theme, alpha=0.9))

    # POC approx = level with most volume / densest closes (simplify: median)
    poc = view["close"].median()
    ax.axhline(poc, color="#FFC857", linestyle=":", linewidth=1.0, alpha=0.6)
    ax.text(view.index[-1] + 0.6, poc, f" POC {poc:.5f}", color="#FFC857", fontsize=7, va="center")

    # Styling
    ax.grid(True, color=GRID, linewidth=0.6, alpha=0.9, linestyle="--")
    ax.tick_params(colors=MUTED, labelsize=8)
    for spine in ax.spines.values():
        spine.set_color(GRID)
    ax.set_xlim(-1, len(view) + 2)
    # y padding
    y_min, y_max = view["low"].min(), view["high"].max()
    pad = (y_max - y_min) * 0.12 if y_max != y_min else y_max * 0.01
    ax.set_ylim(y_min - pad, y_max + pad)

    # Title bar
    fig.suptitle(f"{asset}  •  {direction}  •  {view['close'].iloc[-1]:.5f}", color=TEXT, fontsize=12, weight="800", y=0.97)
    fig.text(0.02, 0.94, ("▲ CALL signal" if is_call else "▼ PUT signal") + "  — AI Trade Forge  •  Anti-repaint • Closed candles only",
             color=theme, fontsize=8.5, weight="700")
    fig.text(0.98, 0.02, "Not financial advice — high risk", color=MUTED, fontsize=6.5, ha="right")

    # watermark
    fig.text(0.5, 0.5, "AI TRADE FORGE", color="white", fontsize=36, weight="800", ha="center", va="center", alpha=0.04, rotation=12)

    buf = io.BytesIO()
    plt.tight_layout(rect=[0, 0, 1, 0.93])
    plt.savefig(buf, format="png", facecolor=DARK_BG, dpi=160, bbox_inches="tight")
    plt.close(fig)
    buf.seek(0)
    return buf.getvalue()
