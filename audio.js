// Synthesized WebAudio: engine drone + one-shot blips. All no-ops if audio is unavailable.

let audioCtx = null, engineOsc = null, engineOsc2 = null, engineGain = null, muted = false;
export const toggleMute = () => { muted = !muted; };
export function initAudio() {
  // iOS can create the context in the 'suspended' state (pointerdown doesn't
  // always count as an audio-unlocking gesture), so retry resume() on every
  // gesture until it's actually running instead of bailing after creation
  if (audioCtx) {
    if (audioCtx.state !== 'running') audioCtx.resume().catch(() => {});
    return;
  }
  try {
    audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    engineGain = audioCtx.createGain();
    engineGain.gain.value = 0;
    const filter = audioCtx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.value = 900;
    engineOsc = audioCtx.createOscillator();
    engineOsc.type = 'sawtooth';
    engineOsc2 = audioCtx.createOscillator();
    engineOsc2.type = 'square';
    engineOsc.connect(filter);
    engineOsc2.connect(filter);
    filter.connect(engineGain);
    engineGain.connect(audioCtx.destination);
    engineOsc.start();
    engineOsc2.start();
    if (audioCtx.state !== 'running') audioCtx.resume().catch(() => {});
  } catch { /* audio unavailable; play silently */ }
}
// `ratio` is speed / top speed (0..1); `silent` mutes the engine (race finished).
export function updateAudio(ratio, throttle, silent) {
  if (!audioCtx || !engineOsc) return;
  const rpm = 55 + ratio * 195 + (throttle ? 12 : 0);
  engineOsc.frequency.setTargetAtTime(rpm, audioCtx.currentTime, 0.05);
  engineOsc2.frequency.setTargetAtTime(rpm * 0.5, audioCtx.currentTime, 0.05);
  const vol = muted || silent ? 0 : 0.025 + ratio * 0.04 + (throttle ? 0.015 : 0);
  engineGain.gain.setTargetAtTime(vol, audioCtx.currentTime, 0.08);
}
// One-shot effect: a pitch sweep with a fast decay (pickups, nitro, cone hits).
export function blip(freq0, freq1, dur, type = 'sawtooth', vol = 0.06) {
  if (!audioCtx || muted) return;
  const osc = audioCtx.createOscillator();
  const g = audioCtx.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq0, audioCtx.currentTime);
  osc.frequency.exponentialRampToValueAtTime(freq1, audioCtx.currentTime + dur);
  g.gain.setValueAtTime(vol, audioCtx.currentTime);
  g.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + dur);
  osc.connect(g);
  g.connect(audioCtx.destination);
  osc.start();
  osc.stop(audioCtx.currentTime + dur);
}
