'use strict';
// Builds the PipeWire filter-chain config (SPA-JSON) for the clean mic.
const { APP } = require('../../core/config');
const { findComp, findLsp, findLookahead, comp } = require('./plugins');

const q = (s) => JSON.stringify(String(s)); // SPA-JSON string quoting
const lin = (db) => Math.pow(10, Number(db) / 20).toFixed(6); // LSP "(G)" ports take linear gain, not dB
const TONE_LABELS = { peaking: 'bq_peaking', lowshelf: 'bq_lowshelf', highshelf: 'bq_highshelf' };
const LSP_COMP = 'http://lsp-plug.in/plugins/ladspa/compressor_mono';

// De-esser: LSP compressor keyed on the sibilance band (sidechain HPF + LPF, 24 dB/oct each).
// It turns the whole voice down while an "s" is over the threshold (wideband, not multiband).
function deessNode(d, lspPath) {
  const lo = Math.max(1000, Number(d.freq) - Number(d.bandwidth) / 2);
  const hi = Math.min(20000, Number(d.freq) + Number(d.bandwidth) / 2);
  return `{ type = ladspa name = deess plugin = ${q(lspPath)} label = ${q(LSP_COMP)}
          control = { "Sidechain type" = 0 "Sidechain mode" = 0 "Sidechain lookahead (ms)" = 0 "Sidechain reactivity (ms)" = 5 "Sidechain preamp (G)" = 1
            "High-pass filter mode" = 2 "High-pass filter frequency (Hz)" = ${lo} "Low-pass filter mode" = 2 "Low-pass filter frequency (Hz)" = ${hi}
            "Compression mode" = 0 "Attack threshold (G)" = ${lin(d.threshold)} "Attack time (ms)" = ${Number(d.attack) || 1} "Release time (ms)" = ${Number(d.release) || 60}
            "Ratio" = ${Number(d.ratio) || 4} "Knee (G)" = ${lin(-6)} "Makeup gain (G)" = 1 "Dry gain (G)" = 0 "Wet gain (G)" = 1 "Input gain (G)" = 1 "Output gain (G)" = 1 } }`;
}
function buildChainConf(s, rnnoisePath) {
  const nodes = [];
  const order = [];
  const extraLinks = []; // (node before limiter) => link
  // High-pass first: removes rumble before RNNoise so it can focus on real noise
  if (Number(s.highpass) > 0) {
    const steep = Number(s.hpSlope) === 24; // 24 dB/oct = two cascaded biquads (Butterworth Q 0.541 + 1.307)
    nodes.push(`{ type = builtin name = hp label = bq_highpass control = { "Freq" = ${Number(s.highpass)} "Q" = ${steep ? 0.541 : 0.707} } }`);
    order.push(['hp', 'In', 'Out']);
    if (steep) {
      nodes.push(`{ type = builtin name = hp2 label = bq_highpass control = { "Freq" = ${Number(s.highpass)} "Q" = 1.307 } }`);
      order.push(['hp2', 'In', 'Out']);
    }
  }
  if (s.rnnoise && rnnoisePath) {
    nodes.push(`{ type = ladspa name = rnnoise plugin = ${q(rnnoisePath)} label = noise_suppressor_mono
          control = { "VAD Threshold (%)" = ${Number(s.vadThreshold)} "VAD Grace Period (ms)" = ${Number(s.vadGrace)} "Retroactive VAD Grace (ms)" = ${Number(s.retroGrace)} } }`);
    order.push(['rnnoise', 'Input', 'Output']);
  }
  if (s.rnnoise && s.rnnoise2 && rnnoisePath) {
    nodes.push(`{ type = ladspa name = rnnoise2 plugin = ${q(rnnoisePath)} label = noise_suppressor_mono
          control = { "VAD Threshold (%)" = ${Number(s.vad2Threshold)} "VAD Grace Period (ms)" = ${Number(s.vad2Grace)} "Retroactive VAD Grace (ms)" = ${Number(s.retro2Grace)} } }`);
    order.push(['rnnoise2', 'Input', 'Output']);
  }
  // Tone: fixed shaping filters a scene can carry (shelves, narrow cuts), before the 10-band EQ.
  (Array.isArray(s.tone) ? s.tone : []).forEach((t, i) => {
    const label = TONE_LABELS[t.type] || 'bq_peaking';
    nodes.push(`{ type = builtin name = tone${i} label = ${label} control = { "Freq" = ${Number(t.freq)} "Q" = ${Number(t.q) || 0.707} "Gain" = ${Number(t.gain)} } }`);
    order.push([`tone${i}`, 'In', 'Out']);
  });
  s.eq.forEach((b, i) => {
    nodes.push(`{ type = builtin name = eq${i} label = bq_peaking control = { "Freq" = ${Number(b.freq)} "Q" = ${Number(b.q) || 1} "Gain" = ${Number(b.gain)} } }`);
    order.push([`eq${i}`, 'In', 'Out']);
  });
  const lspPath = s.deess && s.deess.on ? findLsp() : null;
  if (lspPath) { nodes.push(deessNode(s.deess, lspPath)); order.push(['deess', 'Input', 'Output']); }
  const compLib = !comp.broken ? findComp() : null;
  const compPath = s.comp ? compLib : null;
  if (compPath) {
    nodes.push(`{ type = ladspa name = comp plugin = ${q(compPath)} label = sc4m
          control = { "RMS/peak" = 0.5 "Attack time (ms)" = ${Number(s.compAttack)} "Release time (ms)" = ${Number(s.compRelease)} "Threshold level (dB)" = ${Number(s.compThreshold)} "Ratio (1:n)" = ${Number(s.compRatio)} "Knee radius (dB)" = 6 "Makeup gain (dB)" = ${Number(s.compMakeup)} } }`);
    order.push(['comp', 'Input', 'Output']);
  }
  nodes.push(`{ type = builtin name = gain label = mixer control = { "Gain 1" = ${Math.pow(10, Number(s.outputGainDb) / 20).toFixed(4)} } }`);
  order.push(['gain', 'In 1', 'Out']);
  const laPath = s.limiter && s.limiterType === 'lookahead' ? findLookahead() : null;
  if (laPath) { // swh look-ahead limiter (stereo plugin: the mono signal goes through channel 1)
    nodes.push(`{ type = ladspa name = limiter plugin = ${q(laPath)} label = fastLookaheadLimiter
          control = { "Input gain (dB)" = 0 "Limit (dB)" = ${Number(s.limiterCeiling)} "Release time (s)" = ${(Number(s.limiterRelease) || 100) / 1000} } }`);
    // feed channel 2 the same signal: left unconnected it gets silence and the stereo-linked gain misbehaves
    extraLinks.push((prev) => `{ output = "${prev[0]}:${prev[2]}" input = "limiter:Input 2" }`);
    order.push(['limiter', 'Input 1', 'Output 1']);
  } else if (s.limiter && compLib) { // same sc4m plugin, set up as a fast brick-wall-ish limiter
    nodes.push(`{ type = ladspa name = limiter plugin = ${q(compLib)} label = sc4m
          control = { "RMS/peak" = 1.0 "Attack time (ms)" = 1.5 "Release time (ms)" = 60 "Threshold level (dB)" = ${Number(s.limiterCeiling)} "Ratio (1:n)" = 20 "Knee radius (dB)" = 1 "Makeup gain (dB)" = 0 } }`);
    order.push(['limiter', 'Input', 'Output']);
  }
  const last = order[order.length - 1];
  const links = [];
  for (let i = 0; i < order.length - 1; i++) links.push(`{ output = "${order[i][0]}:${order[i][2]}" input = "${order[i + 1][0]}:${order[i + 1][1]}" }`);
  if (extraLinks.length && order.length > 1) links.push(...extraLinks.map((f) => f(order[order.length - 2])));
  const target = s.master ? `node.target = ${q(s.master)} target.object = ${q(s.master)}` : '';

  return `# Generated by ${APP.name} — ${new Date().toISOString()}
context.properties = { log.level = 2 cpu.zero.denormals = true }
context.spa-libs = {
  audio.convert.* = audioconvert/libspa-audioconvert
  support.*       = support/libspa-support
}
context.modules = [
${s.noRt ? '' : `  { name = libpipewire-module-rt args = { nice.level = -11 } flags = [ ifexists nofail ] }
`}  { name = libpipewire-module-protocol-native }
  { name = libpipewire-module-client-node }
  { name = libpipewire-module-adapter }
  { name = libpipewire-module-filter-chain
    args = {
      node.description = "${APP.desc}"
      media.name       = "${APP.desc}"
      filter.graph = {
        nodes = [
          ${nodes.join('\n          ')}
        ]
        links = [
          ${links.join('\n          ')}
        ]
        inputs  = [ "${order[0][0]}:${order[0][1]}" ]
        outputs = [ "${last[0]}:${last[2]}" ]
      }
      audio.rate = 48000
      audio.channels = 1
      audio.position = [ MONO ]
      capture.props = {
        node.name = "${APP.capture}"
        node.passive = true
        stream.dont-remix = true
        ${target}
      }
      playback.props = {
        node.name = "${APP.node}"
        node.description = "${APP.desc}"
        media.class = Audio/Source
      }
    }
  }
]
`;
}

module.exports = { buildChainConf };
