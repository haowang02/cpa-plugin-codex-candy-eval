package plugin

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"math"
	"net/http"
	"strings"
	"time"
)

const (
	audioTones  = "LSLLSL"
	audioPrompt = "不使用任何外部工具。音频里依次有几声长短不一的蜂鸣，按顺序用 L 表示长音、S 表示短音，只输出这串字母。没有收到音频时只输出 NO_AUDIO。"
	// audioUnsupported is the upstream's error when the model serving a request takes no audio input.
	audioUnsupported = "Audio input is not supported by this model"
)

// audioClip is a base64 WAV of audioTones, 8 kHz 16-bit mono.
var audioClip = func() string {
	const rate = 8000
	var samples []int16
	silence := func(ms int) { samples = append(samples, make([]int16, rate*ms/1000)...) }
	silence(300)
	for _, tone := range audioTones {
		n := rate * 150 / 1000
		if tone == 'L' {
			n *= 4
		}
		for i := range n {
			// Fading in and out over 10 ms avoids clicks.
			volume := min(1, float64(i)/80, float64(n-i)/80)
			samples = append(samples, int16(12000*volume*math.Sin(2*math.Pi*880*float64(i)/rate)))
		}
		silence(300)
	}
	silence(300)
	size := uint32(2 * len(samples))
	var wav bytes.Buffer
	for _, field := range []any{
		[]byte("RIFF"), 36 + size, []byte("WAVEfmt "), uint32(16), uint16(1), uint16(1),
		uint32(rate), uint32(2 * rate), uint16(2), uint16(16), []byte("data"), size, samples,
	} {
		_ = binary.Write(&wav, binary.LittleEndian, field)
	}
	return base64.StdEncoding.EncodeToString(wav.Bytes())
}()

// audioContent attaches the clip as Codex does for Codex credentials, and as inline data, the form CPA
// translates, for other providers.
func audioContent(provider string) codexContent {
	if provider == "codex" {
		return codexContent{Type: "input_audio", AudioURL: "data:audio/wav;base64," + audioClip}
	}
	return codexContent{Type: "input_audio", InputAudio: &inputAudio{audioClip, "wav"}}
}

// audioRecord is one request with audio: its status is heard, unheard, unsupported, failed or skipped.
type audioRecord struct {
	record
	Answer string `json:"answer,omitempty"`
}

func audioRunResponse(body []byte) managementResponse {
	var req runRequest
	if json.Unmarshal(body, &req) != nil {
		return jsonError(http.StatusBadRequest, "请求格式错误")
	}
	req.Model = strings.TrimSpace(req.Model)
	if !validModelName(req.Model, true) {
		return jsonError(http.StatusBadRequest, "请选择模型")
	}
	return startRuns("audio", req, 1, func(id string) {
		records.Audios.add(id, audioRecord{record: skippedRecord(req.Model)})
	}, func(ctx context.Context, auth credential, _ *progress) {
		r := evaluateAudio(ctx, auth, req.Model)
		mu.Lock()
		defer mu.Unlock()
		// Stopping ctx drops the run.
		if ctx.Err() == nil {
			records.Audios.add(auth.ID, r)
			_ = saveStateLocked()
		}
	})
}

// evaluateAudio sends one Codex turn with audio attached. It never retries, as another attempt could be
// served by another model.
func evaluateAudio(ctx context.Context, auth credential, model string) audioRecord {
	started := time.Now()
	r := audioRecord{record: newRecord(model, started)}
	body, headers := codexTurn(auth.ID, model, "", "", textPart("user.text", userProvenance, audioPrompt),
		codexPart{"user.audio", userProvenance, audioContent(auth.Provider)})
	ctx, cancel := withAnswerLimit(ctx, challengeTimeout)
	defer cancel()
	out, err := executeModel(ctx, auth, model, body, headers)
	r.DurationMS, r.usage, r.Answer = time.Since(started).Milliseconds(), out.usage, truncate(out.Answer, 500)
	switch {
	case err != nil && strings.Contains(err.Error(), audioUnsupported):
		r.Status = "unsupported"
	case err != nil:
		r.Status, r.Error = "failed", truncate(err.Error(), 500)
	// A model that hears the tones may still miscount them.
	case strings.Trim(r.Answer, "LS") == "":
		r.Status = "heard"
	default:
		r.Status = "unheard"
	}
	return r
}
