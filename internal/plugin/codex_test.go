package plugin

import (
	"reflect"
	"testing"
)

func TestCodexTurn(t *testing.T) {
	request, headers := codexTurn("auth", "gpt-5.5", "low", "", textPart("user.text", userProvenance, "q"))
	thread, metadata := request.PromptCacheKey, request.ClientMetadata
	if headers.Get("Session-Id") != thread || headers.Get("Thread-Id") != thread || metadata.ThreadID != thread ||
		headers.Get("X-Codex-Turn-Metadata") != metadata.TurnMetadata || request.Input[len(request.Input)-1].Content[0].Text != "q" {
		t.Fatalf("inconsistent turn: headers = %v, metadata = %+v", headers, metadata)
	}
	again, _ := codexTurn("auth", "gpt-5.5", "low", "", textPart("user.text", userProvenance, "q"))
	other, _ := codexTurn("other", "gpt-5.5", "low", "", textPart("user.text", userProvenance, "q"))
	if again.PromptCacheKey == thread || again.ClientMetadata.InstallationID != metadata.InstallationID || other.ClientMetadata.InstallationID == metadata.InstallationID {
		t.Fatal("each turn needs a new thread on its credential's stable installation")
	}
}

func TestCodexTurnDeveloperInstructions(t *testing.T) {
	plain, _ := codexTurn("auth", "gpt-5.5", "", "", textPart("user.text", userProvenance, "q"))
	instructed, _ := codexTurn("auth", "gpt-5.5", "", "Answer directly.", textPart("user.text", userProvenance, "q"))
	context, first := plain.Input[2], instructed.Input[2]
	if len(instructed.Input) != len(plain.Input) || first.Content[0].Text != "Answer directly." || first.Metadata.ContentItemKinds[0] != "generic.developer_instructions" ||
		!reflect.DeepEqual(first.Content[1:], context.Content) || !reflect.DeepEqual(first.Metadata.ContentItemKinds[1:], context.Metadata.ContentItemKinds) ||
		!reflect.DeepEqual(first.Metadata.ContentItemMetadata[1:], context.Metadata.ContentItemMetadata) {
		t.Fatalf("developer instructions must lead the first context message: %+v", first)
	}
}
