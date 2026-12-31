package plugin

import (
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"reflect"
	"testing"
)

func TestAudioClip(t *testing.T) {
	wav, err := base64.StdEncoding.DecodeString(audioClip)
	if err != nil || string(wav[:4])+string(wav[8:16])+string(wav[36:40]) != "RIFFWAVEfmt data" ||
		int(binary.LittleEndian.Uint32(wav[4:])) != len(wav)-8 || int(binary.LittleEndian.Uint32(wav[40:])) != len(wav)-44 {
		t.Fatalf("invalid WAV: %v, header %q", err, wav[:min(44, len(wav))])
	}
}

func TestEvaluateAudio(t *testing.T) {
	const rejection = `{"error":{"code":"invalid_value","message":"Audio input is not supported by this model.","param":"input","type":"invalid_request_error"}}`
	reply := func(raw string) func() (json.RawMessage, error) {
		return func() (json.RawMessage, error) { return json.RawMessage(raw), nil }
	}
	reject := func(status int, message string) func() (json.RawMessage, error) {
		return func() (json.RawMessage, error) {
			return nil, &EnvelopeError{Code: "host_call_failed", Message: message, HTTPStatus: status}
		}
	}
	for _, tc := range []struct {
		name, status string
		reply        func() (json.RawMessage, error)
	}{
		{"heard", "heard", reply(string(mockModelResponse(audioTones + "\n")))},
		{"miscounted", "heard", reply(string(mockModelResponse(audioTones + "S")))},
		{"not heard", "unheard", reply(string(mockModelResponse("NO_AUDIO")))},
		{"rejected request", "unsupported", reject(400, rejection)},
		{"rejected stream", "unsupported", reply(`{"type":"error",` + rejection[1:])},
		{"failed response", "unsupported", reply(`{"status":"failed",` + rejection[1:])},
		{"other invalid value", "failed", reject(400, `{"error":{"code":"invalid_value","message":"Missing required parameter: 'input[0].content[1].audio_url'."}}`)},
		{"unavailable", "failed", reject(503, "busy")},
	} {
		t.Run(tc.name, func(t *testing.T) {
			setupTest(t)
			calls := 0
			hostCall = streamHost(func(_ string, payload any) (json.RawMessage, error) {
				calls++
				body, prompt := sentTurn(payload)
				input := body["input"].([]any)
				message := input[len(input)-1].(map[string]any)
				content := message["content"].([]any)
				kinds := message["internal_chat_message_metadata_passthrough"].(map[string]any)["content_item_kinds"]
				if prompt != audioPrompt || len(content) != 2 || !reflect.DeepEqual(content[1], map[string]any{"type": "input_audio", "audio_url": "data:audio/wav;base64," + audioClip}) ||
					!reflect.DeepEqual(kinds, []any{"user.text", "user.audio"}) {
					t.Errorf("user message = %v", message)
				}
				return tc.reply()
			})
			r := evaluateAudio(context.Background(), credential{ID: "a", Provider: "codex"}, "gpt-6.3-astra")
			if r.Status != tc.status || (r.Error != "") != (tc.status == "failed") || calls != 1 {
				t.Fatalf("record = %+v after %d calls", r, calls)
			}
		})
	}
}

func TestAudioRun(t *testing.T) {
	setupTest(t)
	inline := map[string]any{"type": "input_audio", "input_audio": map[string]any{"data": audioClip, "format": "wav"}}
	hostCall = streamHost(func(method string, payload any) (json.RawMessage, error) {
		if method == "host.auth.list" {
			return json.RawMessage(`{"files":[{"id":"codex","provider":"codex"},{"id":"gemini","provider":"gemini"}]}`), nil
		}
		if method == "host.auth.models" {
			return json.RawMessage(`{"credentials":[]}`), nil
		}
		body, _ := sentTurn(payload)
		input := body["input"].([]any)
		audio := input[len(input)-1].(map[string]any)["content"].([]any)[1]
		if payload.(map[string]any)["auth_id"] == "gemini" && !reflect.DeepEqual(audio, inline) {
			t.Errorf("audio for another provider = %v", audio)
		}
		return mockModelResponse(audioTones), nil
	})
	if r := audioRunResponse([]byte(`{"all":true,"model":"alias"}`)); string(r.Body) != `{"started":2,"unchecked":2}` {
		t.Fatalf("run = %s", r.Body)
	}
	tasks.Wait()
	records, loaded = emptyState(), false
	loadState()
	for _, id := range []string{"codex", "gemini"} {
		if len(records.Audios[id]) != 1 || records.Audios[id][0].Status != "heard" {
			t.Fatalf("saved records = %+v", records.Audios)
		}
	}
}
