// Verifies the Touch/No Touch model against a captured run of real R_100 ticks.
// Run: npx tsx scripts/verify-touch.ts
//
// The tick series below was read from the production /api/market endpoint
// (Volatility 100 Index, 2-second ticks). Using real ticks rather than a synthetic
// walk matters: if the model only behaves on its own assumptions it is not a model
// of anything.
import {
  estimateVolatility, touchProbability, noTouchProbability,
  requiredVolatilityMultiple, barrierDistanceAtBreakEven, normalCdf, inverseNormalCdf,
} from "../src/lib/touch";

let pass = 0, fail = 0;
const check = (label: string, got: unknown, want: unknown, tol = 1e-6) => {
  const ok = typeof got === "number" && typeof want === "number" ? Math.abs(got - want) <= tol : JSON.stringify(got) === JSON.stringify(want);
  if (ok) { pass++; } else { fail++; console.log("FAIL", label, "got", got, "want", want); }
};

// ---- captured real ticks (epoch, quote) -----------------------------
const CAPTURED: Array<[number, number]> = [
  [1796781044,500.73],[1796781046,500.70],[1796781048,500.76],[1796781050,500.88],[1796781052,500.83],
  [1796781054,500.68],[1796781056,500.77],[1796781058,500.76],[1796781060,500.81],[1796781062,500.87],
  [1796781064,500.89],[1796781066,500.57],[1796781068,500.81],[1796781070,500.68],[1796781072,500.67],
  [1796781074,500.75],[1796781076,500.73],[1796781078,500.74],[1796781080,500.44],[1796781082,500.49],
  [1796781084,500.32],[1796781086,500.57],[1796781088,500.57],[1796781090,500.54],[1796781092,500.55],
  [1796781094,500.67],[1796781096,500.57],[1796781098,500.57],[1796781100,500.74],[1796781102,500.76],
  [1796781104,500.68],[1796781106,500.81],[1796781108,500.99],[1796781110,501.18],[1796781112,501.08],
  [1796781114,501.03],[1796781116,500.99],[1796781118,501.04],[1796781120,500.94],[1796781122,500.94],
  [1796781124,500.95],[1796781126,500.84],[1796781128,501.04],[1796781130,501.07],[1796781132,501.15],
  [1796781134,501.09],[1796781136,501.05],[1796781138,501.02],[1796781140,500.85],[1796781142,500.79],
  [1796781144,500.78],[1796781146,500.82],[1796781148,501.05],[1796781150,500.80],[1796781152,500.82],
  [1796781154,500.69],[1796781156,500.64],[1796781158,500.86],[1796781160,500.84],[1796781162,500.76],
  [1796781164,500.73],[1796781166,500.70],[1796781168,500.61],[1796781170,500.52],[1796781172,500.53],
  [1796781174,500.56],[1796781176,500.51],[1796781178,500.63],[1796781180,500.51],[1796781182,500.60],
  [1796781184,500.60],[1796781186,500.61],[1796781188,500.82],[1796781190,500.71],[1796781192,500.73],
  [1796781194,500.89],[1796781196,500.73],[1796781198,500.72],[1796781200,500.59],[1796781202,500.63],
  [1796781204,500.83],[1796781206,500.75],[1796781208,501.00],[1796781210,501.18],[1796781212,501.10],
  [1796781214,500.93],[1796781216,500.85],[1796781218,500.81],[1796781220,500.82],[1796781222,500.93],
  [1796781224,501.03],[1796781226,501.16],[1796781228,501.36],[1796781230,501.27],[1796781232,501.46],
  [1796781234,501.53],[1796781236,501.76],[1796781238,501.53],[1796781240,501.60],[1796781242,501.46],
  [1796781244,501.65],[1796781246,501.55],[1796781248,501.49],[1796781250,501.55],[1796781252,501.44],
  [1796781254,501.57],[1796781256,501.52],[1796781258,501.48],[1796781260,501.33],[1796781262,501.36],
  [1796781264,501.26],[1796781266,501.31],[1796781268,501.26],[1796781270,501.24],[1796781272,501.08],
  [1796781274,500.94],[1796781276,500.95],[1796781278,500.72],[1796781280,500.86],[1796781282,500.89],
  [1796781284,500.84],[1796781286,500.75],[1796781288,500.82],[1796781290,501.10],[1796781292,501.05],
];
const ticks = CAPTURED.map(([epoch, quote]) => ({ epoch, quote }));

const vol = estimateVolatility(ticks)!;
check("vol estimated", vol !== null, true);
check("samples = n-1", vol.samples, CAPTURED.length - 1);
check("tick spacing is 2s", vol.tickSeconds, 2);
check("per-tick vol is small and positive", vol.perTick > 0 && vol.perTick < 0.01, true);
check("drift is near zero", Math.abs(vol.drift) < vol.perTick, true);

const spot = ticks[ticks.length - 1].quote;
const H = 300; // 5 minutes

// ---- the model's ladder ---------------------------------------------
const ladder = [0.02, 0.05, 0.1, 0.2, 0.5].map((pct) => ({
  pct,
  p: touchProbability(pct / 100, vol.perSecond, H)!,
}));

// monotonicity: wider barrier => lower touch probability
for (let i = 1; i < ladder.length; i++) {
  check(`monotone: ${ladder[i].pct}% < ${ladder[i-1].pct}%`, ladder[i].p < ladder[i-1].p, true);
}
// every probability is a probability
for (const row of ladder) check(`in range ${row.pct}%`, row.p >= 0 && row.p <= 1, true);
// complement is exact
for (const row of ladder) {
  check(`complement ${row.pct}%`, row.p + noTouchProbability(row.pct/100, vol.perSecond, H)!, 1, 1e-12);
}

// ---- the decision-relevant number -----------------------------------
// At a 95% payout break-even is 51.28%. How far away must the barrier be
// for each side to reach it?
const BE = 1 / 1.95;
check("break-even at 95%", BE, 0.5128, 0.0001);
const dTouch = barrierDistanceAtBreakEven("touch", vol.perSecond, H, BE)!;
const dNo = barrierDistanceAtBreakEven("notouch", vol.perSecond, H, BE)!;
check("touch needs a closer barrier than notouch", dTouch < dNo, true);
check("touch distance positive", dTouch > 0, true);
// Feeding that distance back in must return break-even.
check("touch distance round-trips", touchProbability(dTouch, vol.perSecond, H)!, BE, 1e-9);
check("notouch distance round-trips", noTouchProbability(dNo, vol.perSecond, H)!, BE, 1e-9);

// ---- required volatility multiple -----------------------------------
// At a very close barrier, Touch is already above break-even: no extra vol needed.
const nearTouch = requiredVolatilityMultiple("touch", 0.00001, vol.perSecond, H, BE);
check("close barrier needs <= 1x vol", nearTouch === null || nearTouch <= 1, true);
// At a very distant barrier, Touch cannot reach break-even at any realistic vol.
const farTouch = requiredVolatilityMultiple("touch", 5, vol.perSecond, H, BE);
check("distant barrier is unreachable", farTouch === null, true);

console.log(`\n${pass} passed, ${fail} failed`);
console.log(`\nMeasured on real R_100 ticks:`);
console.log(`  spot ${spot}  per-tick vol ${(vol.perTick*100).toFixed(5)}%  per-second ${vol.perSecond.toExponential(3)}`);
for (const row of ladder) {
  console.log(`  barrier ${String(row.pct).padStart(4)}% away -> touch ${(row.p*100).toFixed(1)}%  no-touch ${((1-row.p)*100).toFixed(1)}%`);
}
console.log(`  break-even 51.28% needs touch barrier at ${(dTouch*100).toFixed(4)}% (${(dTouch*spot).toFixed(2)} price units)`);
console.log(`  break-even 51.28% needs no-touch barrier at ${(dNo*100).toFixed(4)}% (${(dNo*spot).toFixed(2)} price units)`);
process.exit(fail > 0 ? 1 : 0);
