"use strict";

const audioSelected = new Set();
const audioExpanded = new Set();
const AUDIO_STATUS = {
  heard: ["ok", "听到音频"], unsupported: ["bad", "不支持音频"], unheard: ["err", "没听到"],
  failed: ["err", "出错"], skipped: ["skip", "已跳过"],
};
const audioVerdict = (r) => statusPill(...(AUDIO_STATUS[r.status] || AUDIO_STATUS.failed));

function renderAudioRow(a) {
  const records = a.audios, last = records.at(-1), progress = a.running?.test === "audio" && a.running;
  return credentialRow({
    test: "audio", credential: a, selected: audioSelected.has(a.id), open: audioExpanded.has(a.id), selectable: runnable("audio", a),
    result: progress ? collectionOutcome(progress) : latestResult(last, audioVerdict),
    meta: "", tested: records.length > 0,
    button: collectionButton("audio", a, progress, "测试"),
    history: () => [...records].reverse().map((r) => historyCard(r, `${audioVerdict(r)}${r.answer ? `<p class="mono">${esc(r.answer)}</p>` : ""}${r.error ? `<p class="error">${esc(r.error)}</p>` : ""}`)).join(""),
  });
}

function renderAudio() {
  renderSelection("audio", audioSelected, "测试");
  $("audio-clear").disabled = pending || credentials.every((a) => !a.audios.length);
  renderList("audio", renderAudioRow);
}

function runAudio(body) {
  return startTest("audio", { ...body, model: $("audio-model").value });
}

function initializeAudio() {
  $("audio-model").addEventListener("change", render);
  bindTestActions({ test: "audio", expanded: audioExpanded, renderRows: renderAudio, run: runAudio });
}
